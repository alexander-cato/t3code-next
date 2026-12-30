import * as DateTime from "effect/DateTime";
import { CommandId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  openHydratedQueueEdit,
  queuedEditStarted,
  resolveQueuedEditExit,
  type QueuedRunStatus,
} from "./queuedRunEdit.ts";

const RUN = RunId.make("run-1");

it("only detaches original files from an edit after that exact queued version starts", () => {
  const id = MessageId.make("message");
  const updatedAt = DateTime.makeUnsafe(100);
  const edit = { runId: RUN, messageId: id, expectedUpdatedAt: DateTime.formatIso(updatedAt) };
  const message = { id, runId: RUN, updatedAt };
  const run = { id: RUN, userMessageId: id, startedAt: updatedAt, status: "running" as const };
  const state = { runs: [run], messages: [message] };
  expect(queuedEditStarted(edit, state)).toBe(true);
  expect(queuedEditStarted(edit, undefined)).toBe(false);
  expect(queuedEditStarted(edit, { ...state, runs: [] })).toBe(false);
  expect(queuedEditStarted(edit, { ...state, runs: [{ ...run, status: "cancelled" }] })).toBe(
    false,
  );
  expect(queuedEditStarted(edit, { ...state, runs: [{ ...run, startedAt: null }] })).toBe(false);
  expect(
    queuedEditStarted(edit, {
      ...state,
      messages: [{ ...message, updatedAt: DateTime.makeUnsafe(101) }],
    }),
  ).toBe(false);
  const changed = { ...edit, expectedEditCommandId: CommandId.make("our-edit") };
  expect(queuedEditStarted(changed, state)).toBe(false);
  expect(
    queuedEditStarted(changed, {
      ...state,
      messages: [{ ...message, lastEditCommandId: changed.expectedEditCommandId }],
    }),
  ).toBe(true);
});

const queued = (status = "queued"): ReadonlyArray<QueuedRunStatus> => [{ id: RUN, status }];

function setup(initialRuns: ReadonlyArray<QueuedRunStatus> | null = queued()) {
  const registry = AtomRegistry.make();
  const runs = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(initialRuns);
  const store = makeQueuedRunEditStore<{ readonly runId: RunId; readonly text: string }>({
    registry,
    label: "test-queued-run-edits",
  });
  const exits: Array<{ threadKey: string; text: string }> = [];
  const begin = () =>
    store.begin(
      "env:thread",
      { runId: RUN, text: "draft" },
      { runs, onRunLeftQueue: (threadKey, edit) => exits.push({ threadKey, text: edit.text }) },
    );
  return { registry, runs, store, exits, begin };
}

describe("resolveQueuedEditExit", () => {
  it("keeps a changed edit separately when the thread draft is occupied", () => {
    expect(resolveQueuedEditExit({ editChanged: true, threadDraftEmpty: true })).toBe("kept");
    expect(resolveQueuedEditExit({ editChanged: true, threadDraftEmpty: false })).toBe("saved");
  });
});

it.each(["changed", "failed", "dismissed", "superseded", "ready"])(
  "opens only the tapped revision after a cold read (%s)",
  async (result) => {
    let ready = false;
    let current = 1;
    const read = Promise.withResolvers<void>();
    const message = { id: MessageId.make("row"), updatedAt: DateTime.makeUnsafe(1) };
    let row = { run: { id: RUN, status: "queued" }, message };
    const opened: string[] = [];
    const reports: unknown[] = [];
    const pending = openHydratedQueueEdit({
      read: () => row,
      ready: () => ready,
      isCurrent: () => current === 1,
      load: () => read.promise,
      open: () => opened.push(row.message.id),
      report: (reason) => reports.push(reason),
    });
    expect(opened).toEqual([]);
    if (result === "changed")
      row = { ...row, message: { ...message, updatedAt: DateTime.makeUnsafe(2) } };
    if (result === "dismissed") current = 0;
    if (result === "superseded") current = 2;
    ready = result !== "failed";
    if (ready) read.resolve();
    else read.reject(new Error("Drafts unavailable"));
    await pending;
    expect(opened).toEqual(result === "ready" ? [message.id] : []);
    expect(reports).toHaveLength(ready && result !== "changed" ? 0 : 1);
  },
);

describe("makeQueuedRunEditStore", () => {
  it.each(["running", "cancelled", "failed"])(
    "waits for %s after provisional promotion",
    (status) => {
      const { registry, runs, store, exits, begin } = setup();
      begin();
      registry.set(runs, queued("preparing"));
      registry.set(runs, queued("starting"));
      expect(exits).toEqual([]);
      store.update("env:thread", (edit) => ({ ...edit, text: "Local addition" }));
      registry.set(runs, queued(status));
      registry.set(runs, []);
      expect(exits).toEqual([{ threadKey: "env:thread", text: "Local addition" }]);
    },
  );

  it("bases typing during a save on the acknowledged command and retains the exit watch", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    const finish = store.startSave("env:thread")!;
    store.update("env:thread", (row) => ({ ...row, text: "More changes" }));
    expect(finish(false, CommandId.make("saved"))).toBe(true);
    expect(store.get("env:thread")).toMatchObject({
      text: "More changes",
      expectedEditCommandId: "saved",
    });
    registry.set(runs, queued("cancelled"));
    expect(exits).toEqual([{ threadKey: "env:thread", text: "More changes" }]);
  });

  it("fires once when the edited run leaves the queue, with the latest edit", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    store.update("env:thread", (edit) => ({ ...edit, text: "changed" }));
    registry.set(runs, queued());
    expect(exits).toEqual([]);
    registry.set(runs, queued("running"));
    registry.set(runs, []);
    expect(exits).toEqual([{ threadKey: "env:thread", text: "changed" }]);
  });

  it("waits while the runs are unknown and treats a vanished run as left", () => {
    const { registry, runs, exits, begin } = setup(null);
    begin();
    expect(exits).toEqual([]);
    registry.set(runs, []);
    expect(exits).toHaveLength(1);
  });

  it("stops watching when the edit ends", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    store.end("env:thread");
    registry.set(runs, []);
    expect(exits).toEqual([]);
    expect(store.get("env:thread")).toBeNull();
  });

  it("holds the exit during a save and replays it when the save fails", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    registry.set(runs, []);
    expect(exits).toEqual([]);
    expect(finishSave?.(false)).toBe(false);
    expect(exits).toHaveLength(1);
  });

  it("reports the edit still open when a save fails while its run is queued", () => {
    const { store, exits, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    expect(finishSave?.(false)).toBe(true);
    expect(exits).toEqual([]);
    expect(store.get("env:thread")).toEqual({ runId: RUN, text: "draft" });
  });

  it("allows one save at a time and ends the edit when it succeeds", () => {
    const { registry, store, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    expect(registry.get(store.savingAtom)).toEqual({ "env:thread": true });
    expect(store.startSave("env:thread")).toBeNull();
    expect(finishSave?.(true)).toBe(true);
    expect(store.get("env:thread")).toBeNull();
    expect(registry.get(store.savingAtom)).toEqual({});
  });
});

describe("makeQueuedRunsAtom", () => {
  const thread = (overrides: { archivedAt?: string | null; deletedAt?: string | null } = {}) => ({
    id: "thread-1",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  });

  function setupWatched() {
    const registry = AtomRegistry.make();
    const snapshot = Atom.make<{ threads: ReadonlyArray<ReturnType<typeof thread>> } | null>({
      threads: [thread()],
    });
    let detailReads = 0;
    const detailStatus = Atom.make("live");
    const detail = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(queued());
    const runs = makeQueuedRunsAtom({
      threadId: "thread-1",
      snapshot,
      detailStatus,
      runs: Atom.make((get) => {
        detailReads += 1;
        return get(detail);
      }),
    });
    const store = makeQueuedRunEditStore<{ readonly runId: RunId }>({
      registry,
      label: "test-queued-run-edits",
    });
    const exits: Array<string> = [];
    store.begin("env:thread", { runId: RUN }, { runs, onRunLeftQueue: (key) => exits.push(key) });
    return {
      registry,
      snapshot,
      detailStatus,
      detail,
      store,
      exits,
      detailReads: () => detailReads,
    };
  }

  it("waits while the thread detail is unknown", () => {
    const { registry, snapshot, detail, exits } = setupWatched();
    registry.set(snapshot, null);
    registry.set(detail, null);
    expect(exits).toEqual([]);
    registry.set(detail, []);
    expect(exits).toEqual(["env:thread"]);
  });
});
