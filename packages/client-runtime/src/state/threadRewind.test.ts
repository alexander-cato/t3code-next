import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  REWIND_BUSY_MESSAGE,
  REWIND_THREAD_CHANGED_MESSAGE,
} from "@t3tools/contracts/orchestrationV2";

import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadStructure } from "./models.ts";
import {
  draftHoldsText,
  editAndResendMessage,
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
  let projection = {
    thread: { id: threadId, activeProviderThreadId: "provider", runtimeMode: "full-access" },
    providerThreads: [
      { id: "provider", appThreadId: threadId, ownerNodeId: null, lastRunOrdinal: 2 },
    ],
    checkpoints: [],
    checkpointScopes: [],
    runs: [1, 2].map((ordinal) => ({
      id: `run-${ordinal}`,
      ordinal,
      status: "completed",
      userMessageId: `message-${ordinal}`,
    })),
  } as unknown as ThreadStructure;
  const state = Atom.make({ data: Option.some(projection) }).pipe(Atom.keepAlive);
  const editable = Atom.make({ [messageId]: 1 }).pipe(Atom.keepAlive);
  const update = (change: (current: ThreadStructure) => object) => {
    projection = { ...projection, ...change(projection) } as ThreadStructure;
    registry.set(state, { data: Option.some(projection) });
  };
  const revert = vi.fn((_target: unknown): Effect.Effect<void, CommandFailure> => Effect.void);
  const send = vi.fn((_target: unknown): Effect.Effect<void, CommandFailure> => Effect.void);
  const lastFinished = () => readLastFinishedRunId(registry, state);
  return {
    requestId,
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
    edit: (save: () => Promise<void> = async () => {}, lastFinishedRunId = lastFinished()) =>
      editAndResendMessage({
        registry,
        details: { stateAtom: () => state, editableMessagesAtom: () => editable },
        commands: {
          revertCheckpoint: {
            label: "revert",
            run: (_registry: unknown, target: unknown) => revert(target),
          },
          startTurn: { label: "send", run: (_registry: unknown, target: unknown) => send(target) },
        } as never,
        threadRef,
        messageId,
        lastFinishedRunId,
        text: "Edited",
        newCommandId: requestId,
        newMessageId: MessageId.make(`${name}-message`),
        save,
      }),
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("editAndResendMessage", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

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
        return Effect.fail(new CommandFailure({ message: "no reply" }));
      });
      const result = editor.edit();
      await settle();
      editor.requested(editor.requestId);
      editor.committed();
      await expect(result).resolves.toEqual({
        unrestored: [],
        ...(arrived ? {} : { resendError: new CommandFailure({ message: "no reply" }) }),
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

it("finds recovered text only as whole paragraphs", () => {
  expect(draftHoldsText("Separate\n\nEdited\n\nmessage", "Edited\n\nmessage")).toBe(true);
  expect(draftHoldsText("Edited message", "Edited")).toBe(false);
});
