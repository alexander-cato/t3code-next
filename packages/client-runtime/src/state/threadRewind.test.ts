import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";

import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import {
  REWIND_BUSY_MESSAGE,
  REWIND_THREAD_CHANGED_MESSAGE,
} from "@t3tools/contracts/orchestrationV2";

import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createSentEditRecovery,
  createSentMessageEditor,
  editReceipt,
  draftFromRevision,
  restoreEditFiles,
  editAndResendMessage,
  retainedMessageContext,
  sentMessageDraft,
  type SentMessageAction,
  type SentRevision,
} from "./sentMessageEdit.ts";
import type { ThreadStructure } from "./models.ts";
import {
  draftHoldsText,
  deriveEditableMessages,
  editedMessageError,
  readLastFinishedRunId,
} from "./threadRewind.ts";

class CommandFailure extends Schema.TaggedError<CommandFailure>()("CommandFailure", {
  message: Schema.String,
}) {}

const threadId = ThreadId.make("thread");
const messageId = MessageId.make("message-2");

/** One device: its own copy of the thread, which only changes when the test delivers an update. */
function device(name: string, environment = "host") {
  const registry = AtomRegistry.make();
  const threadRef = { environmentId: EnvironmentId.make(environment), threadId };
  const requestId = CommandId.make(`${name}-rewind`);
  const selection = {
    instanceId: "sample",
    model: "sample-1",
    options: [{ id: "effort", value: "high" }],
  };
  const originalText = "Find the sorting issue";
  const updatedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const opening = {
    type: "user_message",
    updatedAt,
    messageId,
    runId: "run-2",
    inputIntent: "turn_start",
    text: originalText,
    attachments: [],
    createdBy: "user",
  };
  let projection = {
    thread: {
      id: threadId,
      activeProviderThreadId: "provider",
      runtimeMode: "full-access",
      interactionMode: "plan",
      modelSelection: selection,
      lineage: { relationshipToParent: null },
    },
    turnItems: [opening],
    visibleTurnItems: [{ item: opening, visibility: "local" }],
    runtimeRequests: [],
    messages: [{ ...opening, id: messageId, role: "user" }],
    providerSessions: [
      {
        id: "session",
        capabilities: { turns: { supportsActiveSteering: true, supportsTargetedSteering: true } },
      },
    ],
    providerTurns: [{ id: "turn", runAttemptId: "attempt", nodeId: "root", status: "running" }],
    attempts: [{ id: "attempt", attemptOrdinal: 1, reason: "initial", status: "pending" }],
    providerThreads: [
      {
        id: "provider",
        appThreadId: threadId,
        providerSessionId: "session",
        ownerNodeId: null,
        lastRunOrdinal: 2,
      },
    ],
    checkpoints: [],
    checkpointScopes: [],
    runs: [1, 2].map((ordinal) => ({
      id: `run-${ordinal}`,
      ordinal,
      status: "completed",
      startedAt: null,
      activeAttemptId: "attempt",
      rootNodeId: "root",
      modelSelection: selection,
      userMessageId: `message-${ordinal}`,
    })),
  } as unknown as ThreadStructure;
  const state = Atom.make({ data: Option.some(projection) }).pipe(Atom.keepAlive);
  const status = Atom.make("live").pipe(Atom.keepAlive);
  const connection = Atom.make("connected").pipe(Atom.keepAlive);
  const permitted = Atom.make(true).pipe(Atom.keepAlive);
  const action = {
    kind: "replace",
    turnCount: 1,
    view: {
      sourceMessageId: messageId,
      sourceRunId: RunId.make("run-2"),
      sourceUpdatedAt: DateTime.formatIso(updatedAt),
      active: null,
      lastFinishedRunId: RunId.make("run-2"),
      queuedRunIds: [],
      requestIds: [],
      interactionMode: projection.thread.interactionMode,
      runtimeMode: projection.thread.runtimeMode,
      modelSelection: projection.thread.modelSelection,
    },
  } as const;
  const details = {
    stateAtom: () => state,
    quietThreadAtom: () =>
      Atom.make((get) => ({
        projection: Option.getOrThrow(get(state).data),
        environmentId: threadRef.environmentId,
      })),
    editableMessagesAtom: () =>
      Atom.make((get) => {
        const current = Option.getOrThrow(get(state).data);
        return deriveEditableMessages(current, current.visibleTurnItems, {
          hasMoreHistory: false,
          gaps: [],
        });
      }),
    statusAtom: () => status,
  };
  let storage: string | undefined;
  const write = vi.fn(async (data: string) => {
    storage = data;
  });
  const setAside = vi.fn(async (_data: string) => {});
  const readSaved = () =>
    createSentEditRecovery({
      registry,
      read: async () => storage,
      write,
      setAside,
    });
  const recovery = readSaved();
  const editor = createSentMessageEditor({
    registry,
    recovery,
    details: details as never,
    configValueAtom: () =>
      Atom.make({
        providers: [{ instanceId: "sample" }],
        environment: { capabilities: { guardedRewind: true, guardedMessageEdit: true } },
      }) as never,
    connectionPhaseAtom: () => connection as never,
    sessionStateAtom: () =>
      Atom.make((get) =>
        AsyncResult.success({
          authenticated: true,
          permissions: get(permitted) ? ["orchestration:operate"] : [],
        }),
      ) as never,
  });
  const update = (change: (current: ThreadStructure) => object) => {
    projection = { ...projection, ...change(projection) } as ThreadStructure;
    registry.set(state, { data: Option.some(projection) });
  };
  const revert = vi.fn((_target: unknown): Effect.Effect<void, CommandFailure> => Effect.void);
  const amend = vi.fn((_target: unknown): Effect.Effect<void, CommandFailure> => Effect.void);
  const send = vi.fn((_target: unknown): Effect.Effect<void, CommandFailure> => Effect.void);
  const lastFinished = () => readLastFinishedRunId(registry, state);
  const open = (queuedRunId?: RunId) => {
    const edit = editor.open(threadRef, messageId, originalText, queuedRunId);
    const actionAtom = editor.actionAtom(edit);
    return { edit, actionAtom, action: registry.get(actionAtom) };
  };
  return {
    requestId,
    registry,
    recovery,
    editor,
    threadRef,
    readSaved,
    write,
    setAside,
    open,
    setLive: (live: boolean) => registry.set(status, live ? "live" : "synchronizing"),
    disconnect: () => registry.set(connection, "retrying"),
    revoke: () => registry.set(permitted, false),
    current: (atom: Atom.Atom<SentMessageAction>) => registry.get(atom),
    setStatus: (status: ThreadStructure["runs"][number]["status"]) =>
      update(({ runs }) => ({
        runs: runs.map((run) => (run.id === "run-2" ? { ...run, status } : run)),
      })),
    projection: () => projection,
    lastFinished,
    runs: () => projection.runs.map((run) => [run.id, run.status]),
    /** Another device's message, sent and answered. */
    newerRun: () =>
      update(({ runs }) => ({
        runs: [
          ...runs,
          { id: "run-3", ordinal: 3, status: "completed", userMessageId: "message-3" },
        ],
      })),
    revert,
    amend,
    send,
    update,
    requested: (by: CommandId) =>
      update(({ thread }) => ({
        thread: { ...thread, rollbackRequestId: by, rollbackFailure: null },
      })),
    committed: () =>
      update(({ providerThreads, runs }) => ({
        providerThreads: providerThreads.map((thread) => ({ ...thread, lastRunOrdinal: 1 })),
        runs: runs.map((run) => (run.ordinal > 1 ? { ...run, status: "rolled_back" } : run)),
      })),
    edit: (
      save: (
        value: SentRevision,
        previous?: CommandId,
      ) => Promise<void | Awaited<ReturnType<typeof recovery.save>>> = async () => {},
      lastFinishedRunId = lastFinished(),
      reviewed?: ReturnType<typeof open>,
      text = "Edited",
    ) =>
      editAndResendMessage({
        registry,
        details: details as never,
        commands: {
          revertCheckpoint: {
            label: "revert",
            run: (_registry: unknown, target: unknown) => revert(target),
          },
          editQueuedRun: {
            label: "amend",
            run: (_registry: unknown, target: unknown) => amend(target),
          },
          startTurn: { label: "send", run: (_registry: unknown, target: unknown) => send(target) },
        } as never,
        ...(reviewed ?? {
          edit: {
            ...editor.open(threadRef, messageId, originalText),
            lastFinishedRunId,
            turnCount: 1,
          },
          action,
          actionAtom: Atom.make(action),
        }),
        creationSource: "mobile",
        text,
        newCommandId: requestId,
        newMessageId: MessageId.make(`${name}-message`),
        save: async (revision, previous) => (await save(revision, previous)) ?? (async () => {}),
      }),
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("editAndResendMessage", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each(["preparing", "starting", "running"] as const)(
    "uses the original host and keeps files when editing a %s turn without a checkpoint",
    async (status) => {
      const client = device("phone", "remote");
      client.setStatus(status);
      const attachments = [{ type: "file", id: "stored", name: "sample.csv" }];
      const context = { records: [{ kind: "file", attachmentId: "stored" }] };
      client.update(({ visibleTurnItems }) => ({
        visibleTurnItems: visibleTurnItems.map((row) => ({
          ...row,
          item: { ...row.item, attachments, context },
        })),
      }));
      const request = client.open();
      const running = status === "running";
      expect(request.action).toMatchObject({
        kind: running ? "steer" : "amend",
        runId: "run-2",
        view: {
          active: { activeAttemptId: "attempt", rootNodeId: "root" },
          modelSelection: client.projection().thread.modelSelection,
        },
      });
      expect(client.send).not.toHaveBeenCalled();
      expect(client.amend).not.toHaveBeenCalled();
      await client.edit(undefined, undefined, request);
      expect(client.revert).not.toHaveBeenCalled();
      if (running) {
        expect(client.send).toHaveBeenCalledExactlyOnceWith({
          environmentId: "remote",
          input: expect.objectContaining({
            threadId,
            creationSource: "mobile",
            runtimeMode: "full-access",
            interactionMode: "plan",
            dispatchMode: { type: "steer_active", targetRunId: "run-2" },
            sentMessageEdit: expect.objectContaining({
              delivery: { kind: "steer", providerTurnId: "turn" },
            }),
            message: {
              role: "user",
              text: "Edited",
              messageId: "phone-message",
              attachments,
              context,
            },
            resendAfterSocketLoss: false,
          }),
        });
        expect(client.amend).not.toHaveBeenCalled();
      } else {
        expect(client.send).not.toHaveBeenCalled();
        expect(client.amend).toHaveBeenCalledExactlyOnceWith({
          environmentId: "remote",
          input: expect.objectContaining({
            threadId,
            runId: "run-2",
            text: "Edited",
            sentMessageEdit: expect.objectContaining({ delivery: { kind: "amend" } }),
            edit: { messageId, attachments, context },
          }),
        });
      }
    },
  );

  it("requires fresh consent at the startup handoff and after an attempt changes on a second client", async () => {
    const client = device("phone");
    client.setStatus("starting");
    const open = client.open();
    expect(open.action.kind).toBe("amend");
    await expect(
      client.edit(
        async () =>
          client.update(({ attempts }) => ({
            attempts: attempts.map((attempt) => ({ ...attempt, promptLocked: true })),
          })),
        undefined,
        open,
      ),
    ).rejects.toThrow("thread has changed");
    expect(client.current(open.actionAtom).kind).toBe("queue");
    expect(client.amend).not.toHaveBeenCalled();
    client.update(({ runs }) => ({
      runs: runs.map((run) => ({ ...run, activeAttemptId: "another" })),
    }));
    expect(client.current(open.actionAtom).kind).toBe("blocked");
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each(["/goal switch plans", "/logout", "/debug details", "/compact"])(
    "rejects %s before saving, rewinding or sending",
    async (text) => {
      const client = device("desktop");
      const save = vi.fn(async () => {});
      await expect(client.edit(save, undefined, undefined, text)).rejects.toThrow(
        "Command unavailable",
      );
      expect(save).not.toHaveBeenCalled();
      expect(client.revert).not.toHaveBeenCalled();
      expect(client.send).not.toHaveBeenCalled();
    },
  );

  it("keeps pending requests and queued work intact, including a provider that cannot steer", async () => {
    const client = device("phone");
    client.setStatus("running");
    const initial = client.open();
    client.update(() => ({ runtimeRequests: [{ id: "question", status: "pending" }] }));
    expect(client.current(initial.actionAtom)).toMatchObject({ kind: "queue" });
    await expect(client.edit(undefined, undefined, initial)).rejects.toThrow("thread has changed");
    expect(client.send).not.toHaveBeenCalled();
    await client.edit(undefined, undefined, client.open());
    expect(client.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({ dispatchMode: "queue" }),
      }),
    );
    expect(client.revert).not.toHaveBeenCalled();
    client.update(() => ({
      runtimeRequests: [],
      providerSessions: [
        { capabilities: { turns: { supportsActiveSteering: false, supportsInterrupt: false } } },
      ],
    }));
    expect(client.open().action).toMatchObject({ kind: "queue" });
    client.update(() => ({
      providerSessions: [
        { id: "session", capabilities: { turns: { supportsActiveSteering: true } } },
      ],
    }));
    expect(client.open().action).toMatchObject({ kind: "queue" });
    client.update(() => ({ providerSessions: [] }));
    client.setStatus("waiting");
    expect(client.open().action).toMatchObject({ kind: "queue" });
    client.setStatus("completed");
    client.update(() => ({ runtimeRequests: [{ id: "question", status: "pending" }] }));
    expect(client.open().action).toMatchObject({
      kind: "blocked",
      reason: expect.stringMatching(/pending request/),
    });
    client.update(({ runs }) => ({
      runtimeRequests: [],
      runs: [...runs, { id: "next", status: "queued" }],
    }));
    expect(client.open().action).toMatchObject({ kind: "blocked" });
    client.update(({ runs }) => ({
      runs: [...runs, { id: "held", status: "queued", queueHeld: true }],
    }));
    expect(client.open().action).toMatchObject({
      kind: "blocked",
      reason: expect.stringMatching(/paused queue/),
    });
  });

  it("edits only a queued revision while a question owns the composer, even on a held queue", async () => {
    const client = device("phone", "remote");
    client.update(({ runs }) => ({
      runs: runs.map((run) =>
        run.id === "run-2" ? { ...run, status: "queued", queueHeld: true } : run,
      ),
      runtimeRequests: [{ id: "question", status: "pending" }],
    }));
    const queued = client.open(RunId.make("run-2"));
    expect(queued.action).toMatchObject({ kind: "amend", queued: true });
    await client.edit(undefined, undefined, queued);
    expect(client.amend).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: {
        commandId: client.requestId,
        runId: "run-2",
        threadId,
        text: "Edited",
        expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
        edit: { messageId, attachments: [] },
      },
    });
    client.setStatus("starting");
    expect(client.current(queued.actionAtom)).toMatchObject({ kind: "blocked" });
    await expect(client.edit(undefined, undefined, queued)).rejects.toThrow("thread has changed");
    expect(client.amend).toHaveBeenCalledOnce();
    expect(client.send).not.toHaveBeenCalled();
    expect(client.revert).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "interrupted"] as const)(
    "requires a new decision if the turn becomes %s while saving a correction",
    async (status) => {
      const client = device("phone");
      client.setStatus("starting");
      const initial = client.open();
      await expect(
        client.edit(async () => client.setStatus(status), undefined, initial),
      ).rejects.toThrow("thread has changed");
      expect(client.current(initial.actionAtom)).toMatchObject({
        kind: "followUp",
        reason: "finished",
      });
      expect(client.open().action).toMatchObject({ kind: "followUp", reason: "history" });
      client.newerRun();
      expect(client.current(initial.actionAtom).kind).toBe("blocked");
      expect(client.revert).not.toHaveBeenCalled();
      expect(client.send).not.toHaveBeenCalled();
    },
  );

  it("rechecks the host, write access, and source after the draft is saved", async () => {
    for (const change of ["disconnect", "revoke", "sync", "move", "replace"] as const) {
      const client = device("phone");
      client.setStatus("running");
      const initial = client.open();
      await expect(
        client.edit(
          async () => {
            if (change === "sync") client.setLive(false);
            else if (change === "move")
              client.update(({ thread }) => ({
                thread: { ...thread, handoff: { state: "departed" } },
              }));
            else if (change === "replace") client.update(() => ({ visibleTurnItems: [] }));
            else client[change]();
          },
          undefined,
          initial,
        ),
      ).rejects.toThrow();
      expect(client.revert).not.toHaveBeenCalled();
      expect(client.send).not.toHaveBeenCalled();
    }
  });

  it("excludes automated, guest, inherited, and unsent queue rows from sent-message editing", () => {
    const client = device("desktop");
    const projection = client.projection();
    const [local] = projection.visibleTurnItems;
    const rows = [
      {},
      { createdBy: "agent" },
      { createdBy: "system" },
      { scheduledTaskId: "timer" },
      { senderThreadId: "linked" },
      { workflowScript: true },
      { context: { guest: { name: "Reader", text: "Hello" } } },
      { idleCompaction: "onReturn" },
      { messageId: "scheduled-task-message:job:123:manual" },
    ].map((overrides, index) => ({
      ...local,
      item: { ...local!.item, messageId: String(index), ...overrides },
    }));
    const editable = deriveEditableMessages(
      projection,
      [
        ...rows,
        { ...local, visibility: "inherited" },
        { ...local, visibility: "synthetic" },
      ] as unknown as ThreadStructure["visibleTurnItems"],
      { hasMoreHistory: true, gaps: [] },
    );
    expect(editable).toEqual({ 0: null });
    client.setStatus("queued");
    expect(client.open().action.kind).toBe("blocked");

    // While it waits in the queue, a person can still revise what an agent sent.
    client.update(({ messages }) => ({
      messages: messages.map((message) => ({ ...message, createdBy: "agent" })),
    }));
    expect(client.open(RunId.make("run-2")).action).toMatchObject({ kind: "amend", queued: true });
  });

  it("recovers one complete scoped edit after a reload and drops it on a late receipt or environment removal", async () => {
    const client = device("remote", "host-a");
    client.setStatus("running");
    const attachment = {
      type: "file",
      id: "kept",
      name: "plan.md",
      mimeType: "text/plain",
      sizeBytes: 3,
    };
    const context = {
      version: 1,
      records: [
        {
          version: 1,
          kind: "file",
          contextId: toComposerContextId("plan"),
          label: "plan.md",
          attachmentId: "kept",
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    };
    client.update(({ visibleTurnItems }) => ({
      visibleTurnItems: visibleTurnItems.map((row) => ({
        ...row,
        item: { ...row.item, attachments: [attachment], context },
      })),
    }));
    const pending = client.open();
    const stopped = new Error("Reload before receipt");
    let finish: ((delivered: boolean) => Promise<void>) | undefined;
    await expect(
      client.edit(
        async (revision) => {
          finish = await client.recovery.save(revision);
          throw stopped;
        },
        undefined,
        pending,
      ),
    ).rejects.toThrow(stopped);
    const reloaded = client.readSaved();
    await reloaded.load();
    const revisions = client.registry.get(reloaded.pending);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({
      threadRef: client.threadRef,
      text: "Edited",
      attachments: [attachment],
      context,
      messageId: "remote-message",
      commandId: client.requestId,
      guard: {
        sourceMessageId: messageId,
        active: { id: "run-2" },
        delivery: { kind: "steer", providerTurnId: "turn" },
      },
    });
    expect(
      reloaded.forThread(revisions, {
        ...client.threadRef,
        environmentId: EnvironmentId.make("host-b"),
      }),
    ).toBeUndefined();
    await expect(reloaded.save(revisions[0]!)).rejects.toThrow("Check the saved edit");
    await finish!(false);
    const unsubscribe = client.editor.watchRecovery(client.threadRef);
    expect(client.open().edit.recoveredText).toBe("Edited");
    const receipt = { type: "user_message", messageId: "remote-message", runId: "run-2" };
    client.update(({ messages }) => ({
      messages: [...messages, { id: "remote-message", runId: "run-2" }],
      turnItems: [{ ...receipt, status: "pending" }],
    }));
    await settle();
    expect(client.registry.get(client.recovery.pending)[0]?.state).toBe("awaitingReceipt");
    client.update(() => ({ turnItems: [{ ...receipt, status: "completed" }] }));
    await settle();
    expect(client.registry.get(client.recovery.pending)).toHaveLength(0);
    unsubscribe();
    expect(client.send).not.toHaveBeenCalled();
    const removed = await client.recovery.save(revisions[0]!);
    await client.recovery.clearEnvironment(client.threadRef.environmentId);
    await removed(false);
    const next = client.readSaved();
    await next.load();
    expect(client.registry.get(next.pending)).toHaveLength(0);

    await client.write("{ damaged");
    await (
      await next.save(revisions[0]!)
    )(false);
    expect(client.setAside).toHaveBeenCalledExactlyOnceWith("{ damaged");
    expect(client.registry.get(next.pending)).toMatchObject([{ text: "Edited" }]);
    await next.clearEnvironment(client.threadRef.environmentId);
    expect(client.setAside).toHaveBeenLastCalledWith("");
  });

  it("allows only the reopened, definitely rejected revision to supersede itself", async () => {
    const client = device("queue-retry");
    client.setStatus("queued");
    const queued = client.open(RunId.make("run-2"));
    let saved!: SentRevision;
    await expect(
      client.edit(
        async (revision) => {
          saved = revision;
          const finish = await client.recovery.save(revision);
          client.update(() => ({ runtimeRequests: [{ id: "new-question", status: "pending" }] }));
          return finish;
        },
        undefined,
        queued,
      ),
    ).rejects.toThrow("thread has changed");
    expect(client.amend).not.toHaveBeenCalled();
    const reopened = client.open(RunId.make("run-2"));
    expect(reopened.edit).toMatchObject({
      recoveredText: "Edited",
      recoveredCommandId: saved.commandId,
    });
    const revised = { ...saved, commandId: CommandId.make("another-client"), text: "Newer" };
    const second = client.readSaved();
    const finish = await second.save(revised, reopened.edit.recoveredCommandId);
    await expect(client.recovery.save(saved, saved.commandId)).rejects.toThrow(
      "Check the saved edit",
    );
    await finish(false, "unconfirmed");
    await expect(client.recovery.save(saved, revised.commandId)).rejects.toThrow(
      "Check the saved edit",
    );
    expect(client.registry.get(client.recovery.pending)).toMatchObject([
      { state: "unconfirmed", text: "Newer" },
    ]);
  });

  it.each(["retryable", "unconfirmed"] as const)(
    "does not let a second window's pending receipt reverse %s or cause repeated writes",
    async (terminal) => {
      const client = device("window-a");
      client.setStatus("running");
      await client.edit(client.recovery.save, undefined, client.open());
      const other = client.readSaved();
      await other.load();
      const stale = client.registry.get(other.pending)[0]!;
      expect(stale.state).toBe("awaitingReceipt");
      const unsubscribe = client.editor.watchRecovery(client.threadRef);
      client.update(() => ({
        turnItems: [{ type: "user_message", messageId: stale.messageId, status: "pending" }],
      }));
      await settle();
      await other.mark(stale, terminal);
      const writes = client.write.mock.calls.length;
      await client.recovery.load();
      await settle();
      await client.recovery.mark(stale, "awaitingReceipt");
      await other.load();
      expect(client.registry.get(client.recovery.pending)[0]?.state).toBe(terminal);
      expect(client.registry.get(other.pending)[0]?.state).toBe(terminal);
      expect(editReceipt(client.projection(), client.registry.get(other.pending)[0]!)).toBe(
        terminal,
      );
      expect(client.write).toHaveBeenCalledTimes(writes);
      unsubscribe();
    },
  );

  it("lets the same editor retry a definite refusal with a fresh confirmation", async () => {
    const client = device("retry");
    client.setStatus("queued");
    const opened = client.open(RunId.make("run-2"));
    client.amend.mockReturnValueOnce(Effect.fail(new CommandFailure({ message: "Declined" })));
    await expect(client.edit(client.recovery.save, undefined, opened)).rejects.toThrow("Declined");
    expect(client.registry.get(client.recovery.pending)).toMatchObject([{ state: "retryable" }]);
    await expect(client.edit(client.recovery.save, undefined, opened, "Revised")).resolves.toEqual(
      {},
    );
    expect(client.amend).toHaveBeenCalledTimes(2);
    expect(client.registry.get(client.recovery.pending)).toEqual([]);
  });

  it("does not accept another device’s identical queue text and different files as a receipt", async () => {
    const client = device("client-a");
    client.setStatus("queued");
    const queued = client.open(RunId.make("run-2"));
    let saved!: SentRevision;
    client.amend.mockImplementation(() => {
      client.update(({ messages }) => ({
        messages: messages.map((message) => ({
          ...message,
          text: "Edited",
          updatedAt: DateTime.makeUnsafe("2026-01-01T00:01:00Z"),
          lastEditCommandId: "client-b",
          attachments: [{ id: "unrelated" }],
        })),
      }));
      return Effect.fail(new CommandFailure({ message: "Version conflict" }));
    });
    await expect(
      client.edit(
        async (revision) => {
          saved = revision;
        },
        undefined,
        queued,
      ),
    ).rejects.toThrow("Version conflict");
    expect(editReceipt(client.projection(), saved)).toBeUndefined();
    client.update(({ messages }) => ({
      messages: messages.map((message) => ({ ...message, lastEditCommandId: saved.commandId })),
    }));
    expect(editReceipt(client.projection(), saved)).toBe("accepted");
  });

  it("requires consent for each missing file and drops only its own chip", async () => {
    const client = device("detached");
    const attachments = ["gone", "kept"].map((id) => ({
      type: "file" as const,
      id: ChatAttachmentId.make(id),
      name: "same.tsv",
      mimeType: "text/plain",
      sizeBytes: 3,
    }));
    const records = attachments.map((file) => ({
      ...file,
      version: 1 as const,
      kind: "file" as const,
      label: file.name,
      attachmentId: file.id,
      contextId: toComposerContextId(file.id),
    }));
    const chips = records.map((record) => formatComposerContextReference(record));
    const revision = {
      attachments,
      text: "Check " + chips.join(" and "),
      context: { version: 1 as const, records },
    };
    const install = vi.fn(() => true);
    const onUnavailable = vi.fn();
    const release = vi.fn();
    const retry = (omitUnavailable: typeof attachments) =>
      restoreEditFiles({
        registry: client.registry,
        environmentId: EnvironmentId.make("host"),
        attachments,
        createAssetUrl: ({ input }) =>
          Atom.make(AsyncResult.success({ relativeUrl: "/" + input.resource.attachmentId })),
        async prepare(file, url) {
          if (file.id === "gone") throw new Error("Removed");
          return url;
        },
        install,
        release,
        onUnavailable,
        omitUnavailable,
      });
    expect(await retry([])).toBe(false);
    expect(await retry([attachments[1]!])).toBe(false);
    expect(install).not.toHaveBeenCalled();
    expect(onUnavailable).toHaveBeenCalledWith([attachments[0]]);
    expect(release).toHaveBeenCalledTimes(2);
    expect(await retry([attachments[0]!])).toBe(true);
    expect(install).toHaveBeenCalledWith(["/kept"], [attachments[0]]);
    expect(draftFromRevision(revision, [attachments[0]!])).toEqual({
      text: "Check  and " + chips[1],
      context: { version: 1, records: [records[1]] },
    });
  });

  it("recovers a deleted queue row from the saved revision without replacing newer input or sending", async () => {
    const client = device("old-window");
    client.setStatus("queued");
    const file = {
      type: "file" as const,
      id: ChatAttachmentId.make("old-file"),
      name: "saved.tsv",
      mimeType: "text/plain",
      sizeBytes: 3,
    };
    client.amend.mockImplementation(() =>
      Effect.fail(new CommandFailure({ message: "Version conflict" })),
    );
    await expect(
      client.edit(
        async (revision) => client.recovery.save({ ...revision, attachments: [file] }),
        undefined,
        client.open(RunId.make("run-2")),
      ),
    ).rejects.toThrow("Version conflict");
    client.update(() => ({ runs: [], messages: [], turnItems: [] }));
    const reopened = client.readSaved();
    await reopened.load();
    const revision = client.registry.get(reopened.pending)[0]!;
    const query = vi.fn(() => Atom.make(AsyncResult.success({ relativeUrl: "/old/file" })));
    const release = vi.fn();
    let ordinary = "*";
    const install = vi.fn((files: readonly string[]) => {
      if (ordinary) return false;
      ordinary = [draftFromRevision(revision).text, ...files].join(" ");
      return true;
    });
    const recover = () =>
      reopened.restore(revision, (current) =>
        restoreEditFiles({
          environmentId: revision.threadRef.environmentId,
          registry: client.registry,
          createAssetUrl: query,
          attachments: revision.attachments,
          prepare: async (entry, url) => entry.id + url,
          release,
          install: (files) => current() && install(files),
        }),
      );
    await expect(recover()).resolves.toBe(false);
    expect(ordinary).toBe("*");
    expect(release).toHaveBeenCalledWith("old-file/old/file");
    ordinary = "";
    const pending = recover();
    await expect(recover()).resolves.toBe(false);
    await expect(pending).resolves.toBe(true);
    expect(ordinary).toBe("Edited old-file/old/file");
    expect(query).toHaveBeenCalledTimes(2);
    expect(client.amend).toHaveBeenCalledTimes(1);
    expect(client.send).not.toHaveBeenCalled();
  });

  it("persists the full revised request before a destructive rewind", async () => {
    const client = device("rewind");
    let saved: SentRevision | undefined;
    const result = client.edit(async (revision) => {
      expect(client.revert).not.toHaveBeenCalled();
      await client.recovery.save(revision);
      saved = revision;
    });
    await settle();
    client.requested(client.requestId);
    client.committed();
    const reloaded = client.readSaved();
    await reloaded.load();
    expect(client.registry.get(reloaded.pending)).toEqual([saved]);
    expect(saved).toMatchObject({
      text: "Edited",
      messageId: "rewind-message",
      guard: { delivery: { kind: "replace", rollbackRequestId: client.requestId, turnCount: 1 } },
    });
    await result;
  });

  it("holds a confirmed revision if another client starts work immediately after the rewind", async () => {
    const client = device("desktop");
    const result = client.edit();
    await settle();
    client.requested(client.requestId);
    client.committed();
    client.newerRun();
    await expect(result).resolves.toMatchObject({
      resendError: { message: expect.stringMatching(/thread has changed/) },
    });
    expect(client.send).not.toHaveBeenCalled();
  });

  it("lets one of two accepted edits claim a rewind, whatever order its updates arrive in", async () => {
    // The same thread on a host from before it refused overlapping rewinds.
    const first = device("first", "first-device");
    const second = device("second", "second-device");
    const results = [first.edit(), second.edit()];
    await settle();
    // `first`'s rewind commits, but the thread already names `second`.
    for (const seen of [first, second]) {
      seen.requested(first.requestId);
      seen.requested(second.requestId);
      seen.committed();
    }
    const [lost, won] = await Promise.all(results);
    expect(lost).toMatchObject({
      resendError: { message: expect.stringMatching(/not confirmed/) },
    });
    expect(won).toEqual({ unrestored: [] });
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledOnce();
  });

  it("does not claim another device's rewind that arrives while its own is refused", async () => {
    const stale = device("stale");
    let refuse = (_error: CommandFailure) => {};
    stale.revert.mockReturnValue(
      Effect.callback((resume) => {
        refuse = (error) => resume(Effect.fail(error));
      }),
    );
    const result = expect(stale.edit()).rejects.toThrow("already rewinding");
    await settle();
    stale.requested(CommandId.make("other-device"));
    stale.committed();
    await settle();
    refuse(new CommandFailure({ message: "The thread is already rewinding." }));
    await result;
    expect(stale.send).not.toHaveBeenCalled();
  });

  it("asks the host to check the view, and takes one edit per thread until it settles", async () => {
    const editor = device("editor");
    let saved = () => {};
    const first = editor.edit(() => new Promise((resolve) => (saved = resolve)));
    await expect(editor.edit()).rejects.toThrow("Another edit is still being sent");
    saved();
    await settle();
    await expect(editor.edit()).rejects.toThrow("Another edit is still being sent");
    expect(editor.revert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: expect.objectContaining({ lastFinishedRunId: "run-2" }) }),
    );
    editor.requested(editor.requestId);
    editor.committed();
    await expect(first).resolves.toEqual({ unrestored: [] });

    const unsaved = device("unsaved");
    await expect(
      unsaved.edit(async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(unsaved.revert).not.toHaveBeenCalled();
  });

  it("never rewinds a turn that finished after the editor opened", async () => {
    const typing = device("typing");
    const opened = typing.lastFinished();
    typing.newerRun();
    await expect(typing.edit(undefined, opened)).rejects.toThrow("The thread has changed");

    const saving = device("saving");
    let saved = () => {};
    const waiting = saving.edit(() => new Promise((resolve) => (saved = resolve)));
    saving.newerRun();
    saved();
    await expect(waiting).rejects.toThrow("The thread has changed");

    for (const editor of [typing, saving]) {
      expect(editor.revert).not.toHaveBeenCalled();
      expect(editor.send).not.toHaveBeenCalled();
      expect(editor.runs()).toContainEqual(["run-3", "completed"]);
    }
  });

  it("names the run it saw, and translates the host's refusal, when the newer turn is unknown here", async () => {
    for (const refusal of [REWIND_THREAD_CHANGED_MESSAGE, REWIND_BUSY_MESSAGE]) {
      const stale = device("stale");
      stale.revert.mockReturnValue(Effect.fail(new CommandFailure({ message: refusal })));
      await expect(stale.edit()).rejects.toMatchObject({
        message: refusal,
        i18nMessage: [expect.anything()],
      });
      expect(stale.revert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ input: expect.objectContaining({ lastFinishedRunId: "run-2" }) }),
      );
      expect(stale.send).not.toHaveBeenCalled();
    }
  });

  it("follows the thread when the reply is lost, and keeps the text when nothing confirms it", async () => {
    const found = device("found");
    found.revert.mockReturnValue(Effect.failCause(Cause.interrupt()));
    const recovered = found.edit();
    await settle();
    found.requested(found.requestId);
    found.committed();
    await expect(recovered).resolves.toEqual({ unrestored: [] });
    expect(found.send).toHaveBeenCalledOnce();

    for (const reply of [Effect.void, Effect.failCause(Cause.interrupt())]) {
      const late = device("late");
      late.revert.mockReturnValue(reply);
      const result = late.edit();
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(result).resolves.toMatchObject({
        resendError: { message: expect.stringMatching(/not confirmed/) },
      });
      // The host finishes after the wait: the text stays with the person, unsent.
      late.requested(late.requestId);
      late.committed();
      await settle();
      expect(late.send).not.toHaveBeenCalled();
    }
  });

  it("recognizes a delivered steer on the same run even when the reply is lost", async () => {
    const client = device("remote");
    client.setStatus("running");
    client.send.mockImplementation(() => {
      client.update(() => ({
        turnItems: [
          {
            type: "user_message",
            messageId: "remote-message",
            runId: "run-2",
            status: "completed",
          },
        ],
      }));
      return Effect.failCause(Cause.interrupt());
    });
    await expect(client.edit(undefined, undefined, client.open())).resolves.toEqual({});
    expect(client.send).toHaveBeenCalledOnce();
    const offline = device("offline");
    offline.setStatus("running");
    offline.send.mockReturnValue(Effect.failCause(Cause.interrupt()));
    await expect(offline.edit(undefined, undefined, offline.open())).resolves.toMatchObject({
      resendError: { message: expect.stringMatching(/unconfirmed/) },
    });
    expect(offline.send).toHaveBeenCalledOnce();
  });

  it("counts a message whose reply was lost as sent once the thread shows it", async () => {
    for (const arrived of [true, false]) {
      const editor = device("editor");
      editor.send.mockImplementation(() => {
        if (arrived)
          editor.update(({ runs }) => ({
            runs: [
              ...runs,
              { id: "run-3", ordinal: 3, status: "starting", userMessageId: "editor-message" },
            ],
          }));
        return Effect.failCause(Cause.interrupt());
      });
      const result = editor.edit();
      await settle();
      editor.requested(editor.requestId);
      editor.committed();
      await expect(result).resolves.toEqual({
        unrestored: [],
        ...(arrived
          ? {}
          : {
              resendError: expect.objectContaining({
                message: expect.stringMatching(/unconfirmed/),
              }),
            }),
      });
    }
  });
});

it("refuses an oversized edit instead of shortening it, counting what a citation expands to", () => {
  const limit = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  expect(editedMessageError(limit)).toBeNull();
  expect(editedMessageError(`${limit}END`)).toMatch(/3 characters over/);
  const citation = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("host"),
    threadId,
    messageId: MessageId.make("cited"),
    text: "Quoted answer",
    start: 0,
    end: 13,
    prefix: "",
    suffix: "",
  });
  const cited = citation.padEnd(PROVIDER_SEND_TURN_MAX_INPUT_CHARS, "x");
  expect(cited).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  expect(editedMessageError(cited)).toMatch(/characters over/);
});

it("keeps context and citations attached when rewriting a rich message", () => {
  const file = formatComposerContextReference({
    kind: "file",
    contextId: toComposerContextId("spec"),
    label: "spec.md",
  });
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("host"),
    threadId,
    messageId: MessageId.make("quoted"),
    text: "Check me",
    start: 0,
    end: 8,
    prefix: "",
    suffix: "",
  });
  const source = `Review ${file} against ${quote}`;
  const edit = sentMessageDraft(source);
  expect(edit.text).not.toContain("](t3-");
  expect(edit.restore(edit.text.replace("Review", "Check"))).toBe(
    source.replace("Review", "Check"),
  );
  expect(edit.restore("New request")).toBe("New request");
  const full = {
    text: source,
    attachments: [{ id: "stored" }, { id: "unlinked" }],
    context: {
      version: 1,
      records: [{ kind: "file", contextId: toComposerContextId("spec"), attachmentId: "stored" }],
    },
  } as unknown as Parameters<typeof retainedMessageContext>[0];
  expect(retainedMessageContext(full, "New request")).toEqual({
    attachments: [{ id: "unlinked" }],
    context: { version: 1, records: [] },
  });
  expect(retainedMessageContext(full, file).attachments).toEqual(full.attachments);
  const second = formatComposerContextReference({
    kind: "file",
    contextId: toComposerContextId("other"),
    label: "spec.md",
  });
  const repeated = sentMessageDraft(`[spec.md] ${file} and ${second}`);
  expect(repeated.restore("[spec.md] [spec.md 3] before [spec.md 2]")).toBe(
    `[spec.md] ${second} before ${file}`,
  );
});

it("finds recovered text only as whole paragraphs", () => {
  expect(draftHoldsText("Separate\n\nEdited\n\nmessage", "Edited\n\nmessage")).toBe(true);
  expect(draftHoldsText("Edited message", "Edited")).toBe(false);
});
