import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveUsageAccess,
  saveUsageAccess,
  unansweredUsageAccessRequests,
  usageAccessPrompt,
} from "./usageAccess.ts";

describe("resolveUsageAccess", () => {
  it.each(["offline"] as const)(
    "reports %s connections without a session instead of keeping totals pending",
    (connectionPhase) => {
      expect(
        resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false }),
      ).toEqual({
        canReadDiagnostics: false,
        isPending: false,
        error: "This environment is not connected.",
      });
    },
  );

  it.each(["connected"] as const)("waits for a session check while %s", (connectionPhase) => {
    expect(resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false })).toEqual({
      canReadDiagnostics: false,
      isPending: true,
      error: null,
    });
  });

  it("distinguishes a failed check from a resolved grant without diagnostics access", () => {
    const denied = resolveUsageAccess({
      connectionPhase: "connected",
      session: {
        authenticated: true,
        scopes: [AuthOrchestrationReadScope],
        auth: { serverUpdateScope: "environment:maintain" },
      },
      hasSessionError: false,
    });
    const failed = resolveUsageAccess({
      connectionPhase: "connected",
      session: null,
      hasSessionError: true,
    });

    expect(denied).toEqual({
      canReadDiagnostics: false,
      isPending: false,
      error: "This connection does not have access to diagnostics and usage.",
    });
    expect(failed).toEqual({
      canReadDiagnostics: false,
      isPending: false,
      error: "Could not check this connection's access to diagnostics and usage.",
    });
  });
});

describe("unansweredUsageAccessRequests", () => {
  const codex = ProviderInstanceId.make("codex");
  const custom = ProviderInstanceId.make("codex_work");
  const request = (instanceId: ProviderInstanceId) => ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    provider: "codex" as const,
    paths: [],
  });
  const summary = { accessRequests: [request(codex), request(custom)] };
  const config = (
    providerInstances: Record<
      string,
      { driver: string; usageAccess?: "allowed" | "denied"; config?: unknown }
    >,
    providers: ReadonlyArray<{ instanceId: ProviderInstanceId; enabled: boolean }>,
  ) => ({ settings: { providerInstances }, providers }) as unknown as ServerConfig;
  const live = [
    { instanceId: codex, enabled: true },
    { instanceId: custom, enabled: true },
  ];

  it("asks about live agents that have no saved answer", () => {
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: config({}, live) }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([codex, custom]);
  });

  it("drops an agent answered since the summary was scanned", () => {
    const answered = config({ codex: { driver: "codex", usageAccess: "denied" } }, live);
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: answered }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([custom]);
  });

  it("only asks and saves for the ACP agent that was scanned", async () => {
    const instanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acpRegistry");
    const asked = {
      accessRequests: [{ instanceId, driver, provider: "copilot" as const, paths: [] }],
    };
    const current = (agentId: string) =>
      config({ acp: { driver, config: { agentId } } }, [{ instanceId, enabled: true }]);
    const ask = (agentId: string) =>
      unansweredUsageAccessRequests({
        canAnswer: true,
        summary: asked,
        config: current(agentId),
      });
    const prompts = ask("github-copilot-cli").map((request) =>
      usageAccessPrompt(EnvironmentId.make("local"), "Local", request),
    );
    expect(prompts).toHaveLength(1);
    expect(ask("devin")).toEqual([]);

    const saved: ProviderInstanceConfig[] = [];
    const answer = (agentId: string) =>
      saveUsageAccess(
        prompts,
        () => true,
        () => current(agentId),
        ({ input }) => {
          saved.push(input.providerInstanceMutation.instance);
          return Promise.resolve(AsyncResult.success(undefined));
        },
      );
    expect(await answer("devin")).toBeNull();
    expect(saved).toEqual([]);
    expect(await answer("github-copilot-cli")).toBeNull();
    expect(saved).toEqual([
      { driver, config: { agentId: "github-copilot-cli" }, usageAccess: "allowed" },
    ]);
  });
});
