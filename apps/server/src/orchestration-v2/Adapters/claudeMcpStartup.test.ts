import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";

import { makeClaudeMcpStartup } from "./claudeMcpStartup.ts";

const instanceId = ProviderInstanceId.make("claude");

/** A fixture grant shared by every process, which a process sees only when it connects. */
const harness = Effect.gen(function* () {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const account = { valid: false, turnedOff: false };
  const startup = makeClaudeMcpStartup({
    instanceId,
    sessions,
    t3Server: "t3-code",
    isTurnedOff: () => Effect.succeed(account.turnedOff),
    gatewaySignInRequired: () => Effect.succeed(false),
  });
  const open = (id: string, scope = "user") => {
    let status: McpServerStatus["status"] = account.valid ? "connected" : "needs-auth";
    let reconnects = 0;
    const query = {
      mcpServerStatus: Effect.sync((): ReadonlyArray<McpServerStatus> => [
        { name: "docs", status, scope },
      ]),
      reconnectMcpServer: () =>
        Effect.sync(() => {
          reconnects += 1;
          status = account.valid ? "connected" : "needs-auth";
        }),
    };
    return {
      reconnects: () => reconnects,
      turn: Effect.gen(function* () {
        const check = yield* startup.needsCheck(query, [{ name: "docs", status }]);
        if (!check) return;
        yield* startup.report(query, {
          threadId: ThreadId.make(id),
          providerThreadId: ProviderThreadId.make(`provider-${id}`),
        });
      }),
    };
  };
  const notices = Effect.map(sessions.startupFailures, (failures) => failures.length);
  return { account, open, notices, sessions, startup };
});

it.effect("a running process picks up one sign-in with one reconnect", () =>
  Effect.gen(function* () {
    const { account, open, notices } = yield* harness;
    const first = open("a");
    const second = open("b");
    yield* first.turn;
    yield* second.turn;
    yield* second.turn;
    assert.equal(yield* notices, 1);
    assert.equal(first.reconnects() + second.reconnects(), 0);

    account.valid = true;
    const later = open("c");
    yield* later.turn;
    assert.equal(yield* notices, 0);
    yield* second.turn;
    yield* second.turn;
    assert.equal(second.reconnects(), 1);
    assert.equal(yield* notices, 0);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("an expired sign-in brings the notice back without another reconnect", () =>
  Effect.gen(function* () {
    const { account, open, notices, startup, sessions } = yield* harness;
    const running = open("a");
    yield* running.turn;
    yield* sessions.clearStartupFailures(() => true);
    startup.signedIn("docs");
    account.valid = false;
    yield* running.turn;
    yield* running.turn;
    assert.equal(running.reconnects(), 1);
    assert.equal(yield* notices, 1);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("leaves a turned-off server and a project's own server disconnected", () =>
  Effect.gen(function* () {
    const { account, open, startup } = yield* harness;
    const running = open("a");
    const project = open("b", "local");
    yield* running.turn;
    yield* project.turn;
    startup.signedIn("docs");
    account.turnedOff = true;
    yield* running.turn;
    account.turnedOff = false;
    yield* project.turn;
    assert.equal(running.reconnects() + project.reconnects(), 0);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);
