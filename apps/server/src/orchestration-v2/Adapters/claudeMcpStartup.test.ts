import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";

import { makeClaudeMcpStartup } from "./claudeMcpStartup.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";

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
      signIn: Effect.suspend(() => {
        account.valid = true;
        status = "connected";
        return startup.signedIn(query, "docs");
      }),
      /** Claude's own page on this machine finished the sign-in, so CCode heard only its start. */
      finishInBrowser: Effect.gen(function* () {
        yield* startup.signInStarting(query, "docs");
        account.valid = true;
        status = "connected";
      }),
      loseConnection: Effect.sync(() => {
        status = "needs-auth";
      }),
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
  return { account, open, notices };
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
    const { account, open, notices } = yield* harness;
    const running = open("a");
    yield* running.turn;
    yield* open("b").signIn;
    assert.equal(yield* notices, 0);
    account.valid = false;
    yield* running.turn;
    yield* running.turn;
    assert.equal(running.reconnects(), 1);
    assert.equal(yield* notices, 1);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("leaves a turned-off server and a project's own server disconnected", () =>
  Effect.gen(function* () {
    const { account, open } = yield* harness;
    const running = open("a");
    const project = open("b", "local");
    yield* running.turn;
    yield* project.turn;
    yield* open("c").signIn;
    account.turnedOff = true;
    yield* running.turn;
    account.turnedOff = false;
    yield* project.turn;
    assert.equal(running.reconnects() + project.reconnects(), 0);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect(
  "a connection older than the failure neither clears the notice nor uses a reconnect",
  () =>
    Effect.gen(function* () {
      const { account, open, notices } = yield* harness;
      account.valid = true;
      const old = open("old");
      yield* old.turn;
      account.valid = false;
      const fresh = open("fresh");
      yield* fresh.turn;
      yield* old.turn;
      yield* fresh.turn;
      yield* old.turn;
      assert.equal(yield* notices, 1);
      assert.equal(fresh.reconnects(), 0);

      account.valid = true;
      yield* open("later").turn;
      yield* fresh.turn;
      assert.equal(yield* notices, 0);
      assert.equal(fresh.reconnects(), 1);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("chats that were connected together settle on one state when the sign-in expires", () =>
  Effect.gen(function* () {
    const { account, open, notices } = yield* harness;
    account.valid = true;
    const first = open("a");
    const second = open("b");
    yield* first.turn;
    yield* second.turn;
    account.valid = false;
    yield* first.loseConnection;
    yield* first.turn;
    yield* second.turn;
    assert.equal(yield* notices, 1);

    yield* first.signIn;
    yield* second.loseConnection;
    yield* second.turn;
    assert.equal(second.reconnects(), 1);
    assert.equal(yield* notices, 0);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("a sign-in finished in the browser reaches a chat that failed after it opened", () =>
  Effect.gen(function* () {
    const { open, notices } = yield* harness;
    const first = open("a");
    const second = open("b");
    yield* first.turn;
    yield* second.turn;
    yield* first.finishInBrowser;
    yield* first.turn;
    yield* second.turn;
    assert.equal(second.reconnects(), 1);
    assert.equal(yield* notices, 0);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("signing in to a project's own server keeps the shared server's notice", () =>
  Effect.gen(function* () {
    const { open, notices } = yield* harness;
    yield* open("blog").turn;
    yield* open("shop", "local").signIn;
    assert.equal(yield* notices, 1);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);
