import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CHATGPT_WORKSPACE_USAGE_LIMIT_CODE } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { rankNeedsYou } from "./needsYou";

const environmentId = EnvironmentId.make("env");
const NOW = "2026-11-29T12:00:00.000Z";

type Shell = Parameters<typeof rankNeedsYou>[0][number];

const permissionFailure = {
  status: "failed" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastErrorClass: "permission_error" as const,
  lastError: null,
  updatedAt: NOW,
};

function thread(id: string, overrides: Partial<Shell> = {}): Shell {
  return {
    environmentId,
    id: ThreadId.make(id),
    title: id,
    archivedAt: null,
    deletedAt: null,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    } as Shell["lineage"],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    snoozedUntil: null,
    snoozedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: NOW,
    updatedAt: "2026-11-29T10:00:00.000Z",
    ...overrides,
  };
}

const rank = (threads: Shell[]) =>
  rankNeedsYou(threads, { now: NOW, delegatedUnderParent: new Set() }).map(
    (entry) => `${entry.title}:${entry.reason}`,
  );

describe("rankNeedsYou", () => {
  it.each(["orchestrator:project", "chat"])(
    "acknowledges only failures through settlement for %s",
    (id) => {
      const latestRun = {
        runId: RunId.make("old"),
        status: "failed" as const,
        assistantMessageId: null,
        requestedAt: "2026-11-29T11:00:00.000Z",
        startedAt: null,
        completedAt: "2026-11-29T11:30:00.000Z",
      };
      const failed = thread(id, { latestRun, runtime: permissionFailure, lastVisitedAt: null });
      expect(rank([failed])).toEqual([`${id}:failed`]);
      const settled = thread(id, {
        ...failed,
        settledOverride: "settled",
        settledAt: latestRun.completedAt,
        updatedAt: NOW,
      });
      expect(rank([settled])).toEqual([]);
      expect(rank([{ ...settled, settledOverride: null }])).toEqual([]);
      for (const settledAt of [null, "invalid"]) {
        expect(rank([{ ...settled, settledAt }])).toEqual([`${id}:failed`]);
      }
      expect(rank([{ ...settled, settledOverride: "active", settledAt: null }])).toEqual([
        `${id}:failed`,
      ]);
      expect(rank([{ ...settled, hasPendingUserInput: true }])).toEqual([`${id}:input`]);
      const newFailure = { ...latestRun, runId: RunId.make("new"), completedAt: NOW };
      expect(rank([{ ...settled, latestRun: newFailure }])).toEqual([`${id}:failed`]);
    },
  );

  it("keeps only actionable failures and drops them on recovery", () => {
    const latestRun = {
      runId: RunId.make("setup"),
      status: "failed" as const,
      requestedAt: NOW,
      startedAt: null,
      completedAt: NOW,
      assistantMessageId: null,
    };
    const runtime = {
      status: "failed" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastErrorCode: "workspace_preparation_failed",
      lastError:
        "Workspace preparation failed during provision worktree: Git command failed in GitVcsDriver.fetchRemote (/private): git fetch origin failed",
      updatedAt: NOW,
    };
    const failed = thread("setup", { latestRun, runtime, lastVisitedAt: null });
    const blocked = thread("managed", {
      latestRun: { ...latestRun, status: "completed" },
      source: { latestRunPermissionDenied: true, pendingRuntimeRequest: null },
      lastVisitedAt: null,
    });
    expect(rank([blocked])).toEqual(["managed:blocked"]);
    const key = threadKey({ environmentId, threadId: blocked.id });
    const held = {
      approvals: new Set<string>(),
      questions: new Set<string>(),
      chatOnly: new Set<string>(),
      relayed: new Set<string>(),
    };
    for (const [open, card] of [
      [{ ...blocked, hasPendingUserInput: true }, "questions"],
      [{ ...blocked, pendingSubagentRequest: "approval" }, "relayed"],
    ] as const) {
      expect(
        rankNeedsYou([open], {
          now: NOW,
          delegatedUnderParent: new Set(),
          held: { ...held, [card]: new Set([key]) },
        }),
      ).toEqual([]);
    }
    expect(rank([{ ...blocked, runtime: { ...permissionFailure, status: "running" } }])).toEqual(
      [],
    );
    expect(rank([{ ...blocked, hasPendingApprovals: true }])).toEqual(["managed:approval"]);
    expect(rank([{ ...blocked, lastVisitedAt: NOW }])).toEqual([]);
    const entries = rankNeedsYou(
      [
        thread("absent", { latestRun, lastVisitedAt: null }),
        thread("private", {
          latestRun,
          lastVisitedAt: null,
          runtime: {
            ...runtime,
            lastErrorCode: null,
            lastError: "Bearer secret" + "x".repeat(4000),
          },
        }),
        failed,
      ],
      { now: NOW, delegatedUnderParent: new Set() },
    );
    expect(entries.map((entry) => entry.failure)).toEqual(["fetch"]);
    const classified = rankNeedsYou(
      (
        [
          ["provider_error", "t3_workspace_missing"],
          ["usage_limit", CHATGPT_WORKSPACE_USAGE_LIMIT_CODE],
          ["provider_error", "t3_provider_sign_in_required"],
          ["provider_error", "t3_restored_workspace_setup_failed"],
          ["usage_limit", null],
          ["provider_error", null],
          ["transport_error", null],
          ["validation_error", null],
          ["unknown", null],
        ] as const
      ).map(([lastErrorClass, lastErrorCode], index) => ({
        ...failed,
        id: ThreadId.make(String(index)),
        runtime: { ...runtime, lastErrorClass, lastErrorCode },
      })),
      { now: NOW, delegatedUnderParent: new Set() },
    );
    expect(classified.map((entry) => entry.failure)).toEqual([
      "missing",
      "admin_limit",
      "sign_in",
      "workspace",
    ]);
    const instanceId = ProviderInstanceId.make("signed-out");
    const signIn = {
      ...failed,
      runtime: {
        ...runtime,
        lastErrorCode: "t3_provider_sign_in_required",
        signInRequiredInstanceId: instanceId,
      },
    };
    const provider = {
      instanceId,
      auth: { status: "authenticated" as const, authenticatedAt: "2026-11-29T12:00:01.000Z" },
      checkedAt: "2026-11-29T12:00:03.000Z",
    };
    const options = {
      now: NOW,
      delegatedUnderParent: new Set<string>(),
      providersByEnvironment: new Map([[environmentId, [provider]]]),
    };
    expect(rankNeedsYou([signIn, { ...signIn, id: ThreadId.make("second") }], options)).toEqual([]);
    expect(rankNeedsYou([failed], options)[0]?.failure).toBe("fetch");
    expect(
      rankNeedsYou([{ ...signIn, environmentId: EnvironmentId.make("other") }], options)[0]
        ?.failure,
    ).toBe("sign_in");
    expect(
      rankNeedsYou(
        [{ ...signIn, runtime: { ...runtime, lastErrorCode: "t3_provider_sign_in_required" } }],
        options,
      )[0]?.failure,
    ).toBe("sign_in");
    for (const snapshot of [
      { ...provider, auth: { ...provider.auth, authenticatedAt: NOW } },
      { ...provider, auth: { status: "authenticated" as const } },
      { ...provider, instanceId: runtime.providerInstanceId },
      { ...provider, auth: { status: "unknown" as const } },
      { ...provider, auth: { status: "unauthenticated" as const } },
      { ...provider, auth: { ...provider.auth, authenticatedAt: "2026-11-29T11:59:59.000Z" } },
    ]) {
      expect(
        rankNeedsYou([signIn], {
          ...options,
          providersByEnvironment: new Map([[environmentId, [snapshot]]]),
        })[0]?.failure,
      ).toBe("sign_in");
    }
    expect(
      rankNeedsYou(
        [{ ...signIn, latestRun: { ...latestRun, completedAt: "2026-11-29T12:00:02.000Z" } }],
        options,
      )[0]?.failure,
    ).toBe("sign_in");
    expect(JSON.stringify(entries)).not.toMatch(/Bearer|GitVcsDriver/);
    expect(rank([{ ...failed, lastVisitedAt: NOW }])).toEqual([]);
    expect(rank([{ ...failed, runtime: { ...runtime, status: "preparing" } }])).toEqual([]);
    expect(rank([{ ...failed, latestRun: { ...latestRun, status: "completed" } }])).toEqual([]);
    expect(rank([{ ...failed, hasPendingApprovals: true }])).toEqual(["setup:approval"]);
  });

  it("ranks approvals, then questions, guests, ready plans and failures", () => {
    expect(
      rank([
        thread("failed", {
          runtime: permissionFailure,
          latestRun: {
            runId: "run" as never,
            status: "failed",
            assistantMessageId: null,
            requestedAt: "2026-11-29T11:00:00.000Z",
            startedAt: "2026-11-29T11:00:00.000Z",
            completedAt: "2026-11-29T11:30:00.000Z",
          },
          lastVisitedAt: "2026-11-29T11:00:00.000Z",
        }),
        thread("plan", {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestRun: {
            runId: "run" as never,
            status: "completed",
            assistantMessageId: null,
            requestedAt: "2026-11-29T11:00:00.000Z",
            startedAt: "2026-11-29T11:00:00.000Z",
            completedAt: "2026-11-29T11:30:00.000Z",
          },
        }),
        thread("guest", { pendingGuestMessageCount: 2 }),
        thread("question", { hasPendingUserInput: true }),
        thread("subagent-approval", { pendingSubagentRequest: "approval" }),
        thread("idle"),
      ]),
    ).toEqual([
      "subagent-approval:approval",
      "question:input",
      "guest:request",
      "plan:plan",
      "failed:failed",
    ]);
  });

  it("puts the longest wait first within a reason", () => {
    expect(
      rank([
        thread("newer", { hasPendingApprovals: true, updatedAt: "2026-11-29T11:00:00.000Z" }),
        thread("older", { hasPendingApprovals: true, updatedAt: "2026-11-29T09:00:00.000Z" }),
        thread("asked-late", {
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-11-29T11:50:00.000Z",
          updatedAt: "2026-11-29T08:00:00.000Z",
        }),
        thread("asked-early", {
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-11-29T11:10:00.000Z",
        }),
      ]),
    ).toEqual(["older:approval", "newer:approval", "asked-early:input", "asked-late:input"]);
  });

  it("leaves out archived and snoozed threads, and children their parent already shows", () => {
    expect(
      rank([
        thread("archived", { hasPendingApprovals: true, archivedAt: NOW }),
        thread("snoozed-after-asking", {
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-11-29T10:00:00.000Z",
          snoozedAt: "2026-11-29T11:00:00.000Z",
          snoozedUntil: "2026-11-30T12:00:00.000Z",
        }),
        thread("subagent", {
          hasPendingApprovals: true,
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          } as Shell["lineage"],
        }),
      ]),
    ).toEqual([]);
  });

  it("lists a snoozed thread again once it raises its hand", () => {
    expect(
      rank([
        thread("snoozed", {
          hasPendingApprovals: true,
          snoozedAt: "2026-11-29T11:00:00.000Z",
          snoozedUntil: "2026-11-30T12:00:00.000Z",
        }),
      ]),
    ).toEqual(["snoozed:approval"]);
  });
});

describe("stuck delegated workers", () => {
  const worker = {
    worker: { environmentId, threadId: ThreadId.make("worker") },
    workerTitle: "worker",
    parent: { environmentId, threadId: ThreadId.make("parent") },
    runId: RunId.make("run-1"),
    since: "2026-11-29T08:00:00.000Z",
    reason: "stalled" as const,
  };
  const rankWith = (threads: Shell[]) =>
    rankNeedsYou(threads, {
      now: NOW,
      delegatedUnderParent: new Set(),
      workerAttention: new Map([["env:parent", [worker]]]),
    });

  it("lists the parent, after its own questions but before its ready plan", () => {
    const [entry] = rankWith([thread("parent")]);
    expect(entry).toMatchObject({ key: "env:parent", reason: "worker", worker });
    expect(entry?.since).toBe(worker.since);
    expect(rankWith([thread("parent", { hasPendingUserInput: true })])[0]?.reason).toBe("input");
    expect(
      rankWith([
        thread("parent", {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestRun: {
            runId: "run" as never,
            status: "completed",
            assistantMessageId: null,
            requestedAt: "2026-11-29T11:00:00.000Z",
            startedAt: "2026-11-29T11:00:00.000Z",
            completedAt: "2026-11-29T11:30:00.000Z",
          },
        }),
      ])[0]?.reason,
    ).toBe("worker");
  });

  it("never lists the worker itself, which its parent shows", () => {
    expect(
      rankWith([
        thread("worker", {
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          } as Shell["lineage"],
        }),
      ]),
    ).toEqual([]);
  });
});
