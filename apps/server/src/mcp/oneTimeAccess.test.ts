import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as GitManager from "../git/GitManager.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as Project from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OneTimeAccess from "./oneTimeAccess.ts";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { makeOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { type OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderInteractionMode, type RuntimeMode } from "@t3tools/contracts/providerPolicy";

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

const layerPullRequests = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(SourceControlRateLimit.layer),
);
const layerGitManager = GitManager.layer.pipe(Layer.provide(layerPullRequests));
const layerPullRequestsAndIssues = Layer.mergeAll(
  layerPullRequests,
  layerGitManager,
  PullRequestReviewGuideService.layer.pipe(
    Layer.provide(PullRequestReviewGuides.layer),
    Layer.provide(layerPullRequests),
  ),
  PullRequestSyncReactor.layer.pipe(
    Layer.provide(layerGitManager),
    Layer.provide(layerPullRequests),
  ),
  ThreadIssueService.layer.pipe(
    Layer.provideMerge(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([]),
          ),
        ),
        Layer.provide(IssueTrackerBindings.layer),
      ),
    ),
  ),
  WorkspaceFolders.layer,
);

/** Runs as a file is copied, after every check that reads its source. */
let beforeCopy: (path: string) => Effect.Effect<void> = () => Effect.void;
const layerCopyHook = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) =>
    FileSystem.FileSystem.of({
      ...fs,
      copyFile: (from, to) =>
        Effect.suspend(() => beforeCopy(from)).pipe(Effect.andThen(fs.copyFile(from, to))),
    }),
  ),
);

const layerServer = (maxRuntimeMode?: RuntimeMode) =>
  HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      Layer.mergeAll(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerProjectRegistration,
        McpHttpServer.layerThreadToolkit,
        McpHttpServer.layerPullRequestsToolkit,
        McpHttpServer.layerIssuesToolkit,
        McpHttpServer.layerAttachmentToolkit,
      ).pipe(Layer.provide(layerPullRequestsAndIssues)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provide(layerCopyHook),
    Layer.provide(AssetSigner.layer),
    Layer.provideMerge(ServerSecretStore.layer),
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
  userMessageId = MessageId.make(`message:${threadId}`),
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
      userMessageId,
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

const seedMessage = Effect.fnUntraced(function* (
  threadId: ThreadId,
  scheduled: boolean,
  overrides?: Partial<OrchestrationV2ConversationMessage>,
) {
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
      ...overrides,
    },
  });
});

/** One chat in a turn, its provider's client, and the person who reads its cards. */
const makeChat = Effect.fnUntraced(function* (options: {
  readonly id: string;
  readonly registerApprovals?: boolean;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly scheduled?: boolean;
  /** Set for a chat the scheduled chat delegated to. */
  readonly message?: Partial<OrchestrationV2ConversationMessage>;
}) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  if (options.registerApprovals !== false) {
    yield* sessions.showsApprovalRequests(instanceId, { oneTimeAccess: true });
  }
  const threadId = ThreadId.make(options.id);
  yield* createThread(
    threadId,
    "Garden lead",
    options.runtimeMode ?? "auto-accept-edits",
    options.interactionMode,
  );
  yield* seedMessage(threadId, options.scheduled ?? false, options.message);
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

it.effect("ordinary consent cannot request or authorize a one-time call", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const chat = yield* makeChat({
      id: makeOrchestratorThreadId("garden"),
      registerApprovals: false,
    });
    const { sessions } = chat;
    yield* sessions.showsApprovalRequests(ProviderInstanceId.make("other"), {
      oneTimeAccess: true,
    });
    const unavailable = yield* chat.call("t3_thread_send", send);
    refused(unavailable, "escalation_denied");
    assert.isUndefined(unavailable.asked);

    yield* sessions.showsApprovalRequests(instanceId, { oneTimeAccess: true });
    const pending = yield* chat.ask("t3_thread_send", send);
    yield* sessions.showsApprovalRequests(instanceId);
    const ordinary = yield* chat.call("t3_thread_send", send);
    refused(ordinary, "escalation_denied");
    assert.isUndefined(ordinary.asked);
    refused(yield* chat.answer(pending, true, "t3_thread_send", send), "escalation_denied");
    assert.deepEqual(yield* targetMessages, []);
  }).pipe(Effect.provide(layerServer())),
);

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
        { field: "tool", value: "t3_thread_send" },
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

it.effect("a send's files are listed before a person allows it, and copied only after", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const image = (id: string, name: string) =>
      ChatImageAttachment.make({ type: "image", id, name, mimeType: "image/png", sizeBytes: 4 });
    const stored = image("thread-garden-0f8fad5b-d9cb-469f-a165-70867728950e", "stored.png");
    const upload = image("pending-6ba7b810-9dad-41d1-80b4-00c04fd430c8", "upload.png");
    const held = image("thread-garden-release-7c9e6679-7425-40de-944b-e07fc1f90ae7", "held.png");
    const write = (id: string, byte: number) =>
      fs.writeFile(`${attachmentsDir}/${id}.png`, new Uint8Array(4).fill(byte));
    const read = (id: string) =>
      Effect.map(fs.readFile(`${attachmentsDir}/${id}.png`), (bytes) => Array.from(bytes));
    const files = Effect.map(fs.readDirectory(attachmentsDir), (names) => names.toSorted());
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* write(stored.id, 1);
    yield* write(upload.id, 2);
    yield* write(held.id, 5);
    // Text extracted from a document, which the card does not show.
    yield* fs.writeFileString(`${attachmentsDir}/${stored.id}.png.txt`, "Not shown.");
    const before = yield* files;
    yield* createThread(targetThreadId, "Garden release", "full-access");
    yield* seedMessage(targetThreadId, false, { attachments: [held] });
    const earlier = yield* targetMessages;
    const chat = yield* makeChat({ id: "thread:garden", message: { attachments: [stored] } });
    const tool = "t3_thread_send_attachments";
    // The card shows the stored file's own name, not one the call gives it.
    const args = {
      ...send,
      attachments: [{ id: stored.id, name: "other.png" }, upload, { id: held.id }],
    };

    const declined = yield* chat.ask(tool, args);
    assert.deepEqual(
      declined.card.values.filter(({ field }) => field === "attachment"),
      [stored, upload, held].map(({ id, name }) => ({
        field: "attachment",
        name,
        value: `image/png, 4 bytes, ${id}`,
      })),
    );
    refused(yield* chat.answer(declined, false, tool, args), "did not allow");
    assert.deepEqual(yield* targetMessages, earlier);

    for (const { id } of [stored, upload, held]) {
      const original = (yield* read(id))[0]!;
      // Changed while the person decides.
      const swapped = yield* chat.ask(tool, args);
      yield* write(id, 9);
      refused(yield* chat.answer(swapped, true, tool, args), "not what the user was");
      yield* write(id, original);

      // Changed after the last look at the source, as it is copied.
      const raced = yield* chat.ask(tool, args);
      beforeCopy = (path) =>
        path === `${attachmentsDir}/${id}.png` ? write(id, 9).pipe(Effect.orDie) : Effect.void;
      const result = yield* chat.answer(raced, true, tool, args);
      beforeCopy = () => Effect.void;
      refused(result, "the stored file changed");
      yield* write(id, original);

      assert.deepEqual(yield* files, before);
      assert.deepEqual(yield* targetMessages, earlier);
    }

    const allowed = yield* chat.ask(tool, args);
    ran(yield* chat.answer(allowed, true, tool, args));
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { messages } = yield* orchestrator.getThreadProjection(targetThreadId);
    const sent = messages.find(({ text }) => text === send.message)!.attachments;
    assert.deepEqual(
      sent.map(({ name }) => name),
      [stored.name, upload.name, held.name],
    );
    assert.deepEqual(yield* Effect.forEach(sent, ({ id }) => read(id)), [
      [1, 1, 1, 1],
      [2, 2, 2, 2],
      [5, 5, 5, 5],
    ]);
    // Each copy is the message's own, without text nobody approved.
    assert.deepEqual(yield* files, [...before, ...sent.map(({ id }) => `${id}.png`)].toSorted());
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
      runOnWorktreeCreate: false,
    };
    for (const name of ["Build\u200bA\\u{200b}B", "Build\\u{200b}A\u200bB"]) {
      const { card } = yield* chat.ask("t3_project_update", {
        projectId: garden.id,
        scripts: [{ ...script, name }],
      });
      assert.deepInclude(card.values, {
        field: "script",
        name: "Build\\u{200b}A\\u{200b}B",
        value: script.command,
        originalName: name,
      });
    }
    for (const command of ["echo North\u200bA\\u{200b}B", "echo North\\u{200b}A\u200bB"]) {
      const { card } = yield* chat.ask("t3_project_update", {
        projectId: garden.id,
        scripts: [{ ...script, command }],
      });
      assert.deepInclude(card.values, {
        field: "script",
        name: script.name,
        value: "echo North\\u{200b}A\\u{200b}B",
        originalValue: command,
      });
    }
    const update = { projectId: garden.id, scripts: [script] };
    const asked = yield* chat.ask("t3_project_update", update);
    assert.equal(asked.card.action, "project-update");
    assert.include(asked.card.scopes, AuthSettingsWriteScope);
    assert.deepInclude(asked.card.values, {
      field: "script",
      name: script.name,
      value: script.command,
    });
    assert.include(asked.message, "script.runOnWorktreeCreate: Dev server: false");
    const updated = yield* chat.answer(asked, true, "t3_project_update", update);
    ran(updated);

    const read = yield* chat.call("t3_project_read", { projectId: garden.id });
    assert.include(read.text, script.command);
    yield* chat.ask("t3_project_update", { projectId: garden.id, scripts: [] });

    // What a change replaces is on the card beside what it sets.
    const { card } = yield* chat.ask("t3_project_update", {
      projectId: garden.id,
      workspaceRoot: "/garden",
      scripts: [{ ...script, icon: "test" }],
    });
    assert.includeDeepMembers(
      [...card.values],
      [
        { field: "current.workspaceRoot", value: process.cwd() },
        { field: "workspaceRoot", value: "/garden" },
        { field: "current.script.icon", name: script.name, value: "play" },
        { field: "script.icon", name: script.name, value: "test" },
      ],
    );
  }).pipe(Effect.provide(layerServer())),
);

it.effect("no approval covers a script that runs by itself, or a project's chats", () =>
  Effect.gen(function* () {
    const projects = yield* Project.ProjectService;
    const manual = {
      id: "clean",
      name: "Clean",
      command: "./clean.sh",
      icon: "play" as const,
      runOnWorktreeCreate: false,
    };
    const automatic = { ...manual, id: "setup", name: "Setup", runOnWorktreeCreate: true };
    const garden = yield* projects.create({
      commandId: CommandId.make("create-garden"),
      projectId,
      title: "Garden",
      workspaceRoot: process.cwd(),
      scripts: [manual, automatic],
    });
    const chat = yield* makeChat({ id: "thread:garden-scripts" });
    const update = (change: Record<string, unknown>) => ({ projectId: garden.id, ...change });
    for (const change of [
      { scripts: [{ ...manual, runOnSettle: true }, automatic] },
      { scripts: [manual, { ...automatic, command: "./other.sh" }] },
      { scripts: [manual, automatic, { ...automatic, id: "later" }] },
      { workspaceRoot: "/garden" },
    ])
      refused(
        yield* chat.call("t3_project_update", update(change)),
        "cannot be allowed for one call",
      );
    refused(
      yield* chat.call("t3_project_create", {
        title: "Orchard",
        workspaceRoot: "/orchard",
        scripts: [{ ...manual, runOnSettle: true }],
      }),
      "cannot be allowed for one call",
    );
    // One that already runs by itself stays as it is, beside a manual change.
    yield* chat.ask(
      "t3_project_update",
      update({ scripts: [{ ...manual, command: "./tidy.sh" }, automatic] }),
    );

    refused(
      yield* chat.call("t3_project_delete", { projectId: garden.id, force: true }),
      "cannot be allowed for one call",
    );
    yield* chat.ask("t3_project_delete", { projectId: garden.id });
  }).pipe(Effect.provide(layerServer())),
);

it.effect("a pull request or issue card names its operation, and a watch is never offered", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const chat = yield* makeChat({ id: "thread:garden" });
    const pullRequest = {
      threadId: targetThreadId,
      url: "https://github.com/garden/garden/pull/7",
    };
    const issue = { threadId: targetThreadId, url: "https://github.com/garden/garden/issues/7" };
    const cards = yield* Effect.forEach(
      [
        ["link_pull_request", pullRequest],
        ["unlink_pull_request", pullRequest],
        ["unwatch_pull_request", pullRequest],
        ["link_issue", issue],
        ["unlink_issue", issue],
      ] as const,
      ([tool, input]) => Effect.map(chat.ask(tool, input), ({ card }) => ({ tool, card })),
    );
    assert.equal(new Set(cards.map(({ card }) => card.action)).size, cards.length);
    for (const { tool, card } of cards)
      assert.deepEqual(card.values.at(-1), { field: "tool", value: tool });
    refused(yield* chat.call("watch_pull_request", pullRequest), "above this caller's");
  }).pipe(Effect.provide(layerServer())),
);

it.effect("a task bound to a chat is shown and allowed with the chat's own access", () =>
  Effect.gen(function* () {
    const projects = yield* Project.ProjectService;
    yield* projects.create({
      commandId: CommandId.make("create-garden"),
      projectId,
      title: "Garden",
      workspaceRoot: process.cwd(),
    });
    yield* createThread(targetThreadId, "Garden release", "auto");
    const scheduler = yield* ScheduledTaskService.ScheduledTaskService;
    const { task } = yield* scheduler.upsert({
      enabled: true,
      title: "Nightly notes",
      prompt: "Publish the notes.",
      schedule: { type: "interval", everyMs: 86_400_000 },
      projectId,
      threadId: targetThreadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const setMode = (runtimeMode: RuntimeMode) =>
      orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`mode:${runtimeMode}`),
        threadId: targetThreadId,
        runtimeMode,
      });
    const chat = yield* makeChat({ id: "thread:garden" });
    const run = { taskId: task.id };

    const asked = yield* chat.ask("run_scheduled_task_now", run);
    assert.includeDeepMembers(
      [...asked.card.values],
      [
        { field: "thread", name: "Garden release", value: targetThreadId },
        { field: "runtimeMode", value: "auto" },
      ],
    );
    assert.lengthOf(
      asked.card.values.filter(({ field }) => field === "runtimeMode"),
      1,
    );
    yield* setMode("full-access");
    refused(
      yield* chat.answer(asked, true, "run_scheduled_task_now", run),
      "not what the user was",
    );
    assert.deepEqual(yield* targetMessages, []);

    const allowed = yield* chat.ask("run_scheduled_task_now", run);
    ran(yield* chat.answer(allowed, true, "run_scheduled_task_now", run));
    assert.deepEqual(yield* targetMessages, [task.prompt]);
  }).pipe(Effect.provide(layerServer())),
);

it.effect("work a scheduled run delegated, and the turn that wakes it, do not wait either", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const nightly = yield* makeChat({ id: "thread:nightly", scheduled: true });
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const wakeId = MessageId.make("message:wake");
    yield* seedMessage(nightly.threadId, false, {
      id: wakeId,
      createdBy: "agent",
      delegatedCompletion: {
        parentRunId: RunId.make(`run:${nightly.threadId}`),
        generation: 1,
        taskIds: [NodeId.make("node:task")],
      },
    });
    yield* setRun(nightly.threadId, "run", "completed");
    yield* setRun(nightly.threadId, "wake", "running", 2, wakeId);
    refused(yield* nightly.call("t3_thread_send", send), "scheduled run does not wait");

    const delegateOf = Effect.fnUntraced(function* (parent: { readonly threadId: ThreadId }) {
      const child = yield* makeChat({
        id: `${parent.threadId}-child`,
        message: { createdBy: "agent", senderThreadId: parent.threadId },
      });
      const { thread } = yield* projections.getThreadProjection(child.threadId);
      yield* projections.apply({
        id: EventId.make(`lineage:${child.threadId}`),
        type: "thread.metadata-updated",
        threadId: child.threadId,
        occurredAt: EPOCH,
        payload: {
          ...thread,
          lineage: {
            parentThreadId: parent.threadId,
            relationshipToParent: "subagent",
            rootThreadId: parent.threadId,
          },
        },
      });
      yield* projections.apply({
        id: EventId.make(`task:${child.threadId}`),
        type: "subagent.updated",
        threadId: parent.threadId,
        occurredAt: EPOCH,
        payload: {
          id: NodeId.make(`node:${child.threadId}`),
          threadId: parent.threadId,
          runId: RunId.make(`run:${parent.threadId}`),
          parentNodeId: NodeId.make(`root:${child.threadId}`),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          providerThreadId: null,
          childThreadId: child.threadId,
          nativeTaskRef: null,
          prompt: "Check the links.",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: EPOCH,
          completedAt: null,
          updatedAt: EPOCH,
        },
      });
      return child;
    });
    const unattended = yield* delegateOf(nightly);
    refused(yield* unattended.call("t3_thread_send", send), "scheduled run does not wait");
    const attended = yield* delegateOf(yield* makeChat({ id: "thread:garden" }));
    yield* attended.ask("t3_thread_send", send);
  }).pipe(Effect.provide(layerServer())),
);

it.effect("stays refused, without asking, where no person may lift it for one call", () =>
  Effect.gen(function* () {
    yield* createThread(targetThreadId, "Garden release", "full-access");
    const plan = yield* makeChat({ id: "thread:plan", interactionMode: "plan" });
    refused(yield* plan.call("t3_thread_send", send), "escalation_denied");
    const scheduled = yield* makeChat({ id: "thread:scheduled", scheduled: true });
    refused(yield* scheduled.call("t3_thread_send", send), "scheduled run does not wait");
    const launch = {
      title: "Deploy",
      message: "Deploy it.",
      runtimeMode: "full-access",
      projectId,
    };
    // A launched chat acts on its own at the broader mode, which one approval cannot cover.
    const launcher = yield* makeChat({ id: "thread:launcher" });
    refused(yield* launcher.call("t3_thread_launch", launch), "escalation_denied");
    const lead = yield* makeChat({ id: makeOrchestratorThreadId("garden") });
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
      asked.card.values.at(-2)?.value,
      "Ship \u{1f468}\u200d\u{1f469}\u2764\ufe0f\\u{202e} txt\\u{e0041}\\u{200d}\nruntimeMode: auto",
    );
    assert.include(asked.message, "\n  runtimeMode: auto");
    assert.equal(asked.card.values.at(-2)?.originalValue, hidden);
    for (const [message, visible] of [
      ["North\r\nSouth", "North\\u{000d}\nSouth"],
      ["North\\u{000d}\nSouth", "North\\u{000d}\nSouth"],
      ["North\rA\\u{000d}B", "North\\u{000d}A\\u{000d}B"],
      ["North\\u{000d}A\rB", "North\\u{000d}A\\u{000d}B"],
    ] as const) {
      const result = yield* chat.ask("t3_thread_send", { threadId: targetThreadId, message });
      assert.equal(result.card.values.at(-2)?.value, visible);
      assert.equal(result.card.values.at(-2)?.originalValue, message);
    }
    const schemas = [
      {
        type: "object",
        properties: { item: { type: "object" }, "item.properties.code": { type: "string" } },
      },
      {
        type: "object",
        properties: { item: { type: "object", properties: { code: { type: "string" } } } },
      },
      ...["Build\u200bA\\u{200b}B", "Build\\u{200b}A\u200bB", "Build A", "Build\tA"].map((key) => ({
        type: "object",
        properties: { [key]: { type: "string" } },
      })),
      { enum: ["false", false, "1", 1, "null", null, "{}", {}, "[]", []] },
    ];
    for (const outputSchema of schemas) {
      const { card } = yield* chat.ask("t3_thread_send", { ...send, outputSchema });
      const schema = card.values.find((item) => item.field === "outputSchema")!;
      assert.equal(schema.originalValue ?? schema.value, JSON.stringify(outputSchema));
      assert.notInclude(schema.value, "\u200b");
      assert.notProperty(schema, "expanded");
    }
    assert.deepEqual(OneTimeAccess.accessValues({ settings: { env: {}, on: false }, to: null }), [
      { field: "settings.env", value: "{}" },
      { field: "settings.on", value: "false" },
      { field: "to", value: "null" },
    ]);
    const large = { threadId: targetThreadId, message: "x".repeat(20_001) };
    refused(yield* chat.call("t3_thread_send", large), "too large to show");
    for (const outputSchema of [
      Object.fromEntries(Array.from({ length: 100 }, (_, index) => [index, true])),
      { ["x".repeat(10_000)]: { a: true, b: false } },
    ]) {
      refused(yield* chat.call("t3_thread_send", { ...send, outputSchema }), "too large to show");
    }
  }).pipe(Effect.provide(layerServer())),
);
