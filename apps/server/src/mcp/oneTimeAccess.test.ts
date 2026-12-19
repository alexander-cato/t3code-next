import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CommandId,
  EventId,
  MessageId,
  makeOrchestratorThreadId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInteractionMode,
  RunId,
  type RuntimeMode,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Project from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OneTimeAccess from "./oneTimeAccess.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5" };
const projectId = ProjectId.make("project:garden");
const targetThreadId = ThreadId.make("thread:garden-release");

// Commands stay queued: no test needs a provider to run the turn it starts.
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("unused"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerServer = (maxRuntimeMode?: RuntimeMode) =>
  HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      Layer.mergeAll(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerProjectRegistration,
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {},
        maxRuntimeMode && {
          organization: "Garden",
          lockedSettings: [],
          limits: { maxRuntimeMode },
        },
      ),
    ),
    Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(NodeCrypto.layer))),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-one-time-access-",
        name: "one-time-access",
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      }),
    ),
    Layer.provideMerge(DocumentText.layer),
    Layer.provideMerge(NodeHttpServer.layerTest),
  );

const createThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  title: string,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode = "default",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title,
    modelSelection,
    runtimeMode,
    interactionMode,
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const setRun = Effect.fnUntraced(function* (
  threadId: ThreadId,
  run: string,
  status: "running" | "completed",
  ordinal = 1,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`${run}:${threadId}`);
  yield* projections.apply({
    id: EventId.make(`${status}:${runId}`),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: EPOCH,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${threadId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: EPOCH,
      startedAt: EPOCH,
      completedAt: status === "completed" ? EPOCH : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
});

const seedMessage = Effect.fnUntraced(function* (threadId: ThreadId, scheduled: boolean) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make(`message:${threadId}`),
    type: "message.updated",
    threadId,
    occurredAt: EPOCH,
    payload: {
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: RunId.make(`run:${threadId}`),
      nodeId: null,
      role: "user",
      text: "Ship the garden release.",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("task:nightly") } : {}),
      createdAt: EPOCH,
      updatedAt: EPOCH,
    },
  });
});

/** One chat in a turn, its provider's client, and the person who reads its cards. */
const makeChat = Effect.fnUntraced(function* (options: {
  readonly id: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly scheduled?: boolean;
}) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.showsApprovalRequests(instanceId);
  const threadId = ThreadId.make(options.id);
  yield* createThread(
    threadId,
    "Garden lead",
    options.runtimeMode ?? "auto-accept-edits",
    options.interactionMode,
  );
  yield* seedMessage(threadId, options.scheduled ?? false);
  yield* setRun(threadId, "run", "running");
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const issued = yield* registry.issue({
    threadId,
    providerInstanceId: instanceId,
    capabilities: new Set(["orchestration"]),
  });
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(
      HttpClientRequest.bearerToken(issued.config.authorizationHeader.slice("Bearer ".length)),
    ),
  );
  const call = Effect.fnUntraced(function* (
    name: string,
    args: Record<string, unknown>,
    reply?: { readonly requestState: string; readonly action: "accept" | "decline" },
  ) {
    const response = yield* http.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-method": "tools/call",
        "mcp-name": name,
        "mcp-protocol-version": "2026-07-28",
      },
      body: HttpBody.jsonUnsafe({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          ...(reply === undefined
            ? {}
            : {
                requestState: reply.requestState,
                inputResponses: { "one-time-access": { action: reply.action } },
              }),
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
            "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
          },
        },
      }),
    });
    const { result } = (yield* response.json) as {
      readonly result: {
        readonly content?: ReadonlyArray<{ readonly text: string }>;
        readonly isError?: boolean;
        readonly requestState?: string;
        readonly inputRequests?: Record<string, { readonly params: { readonly message: string } }>;
      };
    };
    const request = result.inputRequests?.["one-time-access"];
    return {
      asked:
        request === undefined
          ? undefined
          : { requestState: result.requestState!, message: request.params.message },
      text: (result.content ?? []).map((part) => part.text).join(""),
      isError: result.isError === true,
    };
  });
  const ask = Effect.fnUntraced(function* (name: string, args: Record<string, unknown>) {
    const result = yield* call(name, args);
    if (result.asked === undefined) return assert.fail(`not asked: ${result.text}`);
    const card = yield* sessions.findApprovalRequest(threadId, result.asked.message);
    return { ...result.asked, card: card!.accessRequest! };
  });
  /** The adapter leaves the person's answer, then the client calls again with its own. */
  const answer = Effect.fnUntraced(function* (
    asked: { readonly requestState: string; readonly message: string },
    approved: boolean,
    name: string,
    args: Record<string, unknown>,
  ) {
    yield* sessions.answerApprovalRequests(threadId, asked.message, approved);
    return yield* call(name, args, {
      requestState: asked.requestState,
      action: approved ? "accept" : "decline",
    });
  });
  return { threadId, sessions, call, ask, answer };
});

type Result = { readonly text: string; readonly isError: boolean };
const refused = (result: Result, text: string) => {
  assert.isTrue(result.isError, JSON.stringify(result));
  assert.include(result.text, text);
};
const ran = (result: Result) => assert.isFalse(result.isError || result.text === "", result.text);

const targetMessages = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { messages } = yield* orchestrator.getThreadProjection(targetThreadId);
  return messages.map((message) => message.text);
});

const send = { threadId: targetThreadId, message: "Publish the notes.\nThen stop." };

it.effect("an orchestrator below full access sends to a full-access chat once, if allowed", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const lead = yield* makeChat({ id: makeOrchestratorThreadId("garden") });

    const declined = yield* lead.ask("t3_thread_send", send);
    assert.deepEqual(declined.card, {
      action: "thread-send",
      scopes: [AuthOrchestrationOperateScope],
      values: [
        { field: "thread", name: "Garden release", value: targetThreadId },
        { field: "runtimeMode", value: "full-access" },
        { field: "message", value: send.message },
      ],
    });
    refused(yield* lead.answer(declined, false, "t3_thread_send", send), "did not allow");
    assert.deepEqual(yield* targetMessages, []);

    // The client says yes, and the person never answered.
    const unseen = yield* lead.ask("t3_thread_send", send);
    refused(
      yield* lead.call("t3_thread_send", send, { ...unseen, action: "accept" }),
      "no current approval",
    );
    assert.deepEqual(yield* targetMessages, []);

    const asked = yield* lead.ask("t3_thread_send", send);
    const changed = { ...send, message: "Delete the notes." };
    refused(yield* lead.answer(asked, true, "t3_thread_send", changed), "not what the user was");
    assert.deepEqual(yield* targetMessages, []);

    const allowed = yield* lead.ask("t3_thread_send", send);
    const sent = yield* lead.answer(allowed, true, "t3_thread_send", send);
    ran(sent);
    assert.deepEqual(yield* targetMessages, [send.message]);

    // The same approval again, as a retry or a reconnect would bring it.
    refused(
      yield* lead.call("t3_thread_send", send, { ...allowed, action: "accept" }),
      "no current approval",
    );
    assert.deepEqual(yield* targetMessages, [send.message]);
    // Nothing carries over: the next send asks, and the chat's own access is as it was.
    yield* lead.ask("t3_thread_send", send);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { thread } = yield* orchestrator.getThreadProjection(lead.threadId);
    assert.equal(thread.runtimeMode, "auto-accept-edits");
  }).pipe(Effect.provide(layerServer())),
);

it.effect("an approval ends with its turn, with the target's state, and after its wait", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "auto");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* makeChat({ id: "thread:garden" });

    const beforeRaise = yield* chat.ask("t3_thread_send", send);
    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("raise"),
      threadId: targetThreadId,
      runtimeMode: "full-access",
    });
    refused(yield* chat.answer(beforeRaise, true, "t3_thread_send", send), "not what the user was");

    const late = yield* chat.ask("t3_thread_send", send);
    yield* TestClock.adjust(McpProviderSessions.ACCESS_REQUEST_WAIT_MS);
    refused(yield* chat.answer(late, false, "t3_thread_send", send), "Nobody answered");

    const stopped = yield* chat.ask("t3_thread_send", send);
    yield* setRun(chat.threadId, "run", "completed");
    refused(yield* chat.answer(stopped, true, "t3_thread_send", send), "no longer owns");
    const other = yield* Effect.andThen(
      setRun(chat.threadId, "later-run", "running", 2),
      chat.ask("t3_thread_send", send),
    );
    assert.notEqual(other.requestState, stopped.requestState);
    assert.deepEqual(yield* targetMessages, []);
  }).pipe(Effect.provide(layerServer())),
);

it.effect("a project's script is shown in full, and changes once", () =>
  Effect.gen(function* () {
    const projects = yield* Project.ProjectService;
    const garden = yield* projects.create({
      commandId: CommandId.make("create-garden"),
      projectId,
      title: "Garden",
      workspaceRoot: process.cwd(),
    });
    const chat = yield* makeChat({ id: "thread:garden-scripts" });
    const script = {
      id: "dev",
      name: "Dev server",
      command: "npm run dev -- --port 4100",
      icon: "play",
      runOnWorktreeCreate: true,
    };
    const update = { projectId: garden.id, scripts: [script] };
    const asked = yield* chat.ask("t3_project_update", update);
    assert.equal(asked.card.action, "project-update");
    assert.include(asked.card.scopes, AuthSettingsWriteScope);
    assert.deepInclude(asked.card.values, {
      field: "script",
      name: script.name,
      value: script.command,
    });
    assert.include(asked.message, "script.runOnWorktreeCreate: Dev server: true");
    const updated = yield* chat.answer(asked, true, "t3_project_update", update);
    ran(updated);

    const read = yield* chat.call("t3_project_read", { projectId: garden.id });
    assert.include(read.text, script.command);
    yield* chat.ask("t3_project_update", { projectId: garden.id, scripts: [] });
  }).pipe(Effect.provide(layerServer())),
);

it.effect("stays refused, without asking, where no person may lift it for one call", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const plan = yield* makeChat({ id: "thread:plan", interactionMode: "plan" });
    refused(yield* plan.call("t3_thread_send", send), "escalation_denied");
    const scheduled = yield* makeChat({ id: "thread:scheduled", scheduled: true });
    refused(yield* scheduled.call("t3_thread_send", send), "scheduled run does not wait");
    const lead = yield* makeChat({ id: makeOrchestratorThreadId("garden") });
    const launch = {
      title: "Deploy",
      message: "Deploy it.",
      runtimeMode: "full-access",
      projectId,
    };
    refused(yield* lead.call("t3_thread_launch", launch), "escalation_denied");
    assert.deepEqual(yield* targetMessages, []);
  }).pipe(Effect.provide(layerServer())),
);

it.effect("an administrator's ceiling stays a refusal", () =>
  Effect.gen(function* () {
    const chat = yield* makeChat({ id: "thread:capped" });
    refused(
      yield* chat.call("t3_project_create", { title: "Garden", workspaceRoot: "/garden" }),
      "capability_denied",
    );
  }).pipe(Effect.provide(layerServer("auto"))),
);

it.effect("what a person reads leaves nothing out and hides no character", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const chat = yield* makeChat({ id: "thread:hidden" });
    const hidden =
      "Ship \u{1f468}\u200d\u{1f469}\u2764\ufe0f\u202e txt\u{e0041}\u200d\nruntimeMode: auto";
    const asked = yield* chat.ask("t3_thread_send", { threadId: targetThreadId, message: hidden });
    assert.equal(
      asked.card.values.at(-1)?.value,
      "Ship \u{1f468}\u200d\u{1f469}\u2764\ufe0f\\u{202e} txt\\u{e0041}\\u{200d}\nruntimeMode: auto",
    );
    assert.include(asked.message, "\n  runtimeMode: auto");
    assert.deepEqual(OneTimeAccess.accessValues({ settings: { env: {}, on: false }, to: null }), [
      { field: "settings.env", value: "{}" },
      { field: "settings.on", value: "false" },
      { field: "to", value: "null" },
    ]);
    const large = { threadId: targetThreadId, message: "x".repeat(20_001) };
    refused(yield* chat.call("t3_thread_send", large), "too large to show");
  }).pipe(Effect.provide(layerServer())),
);
