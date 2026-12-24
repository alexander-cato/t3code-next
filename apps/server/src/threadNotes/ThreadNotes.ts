import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  DAILY_RECAPS_LISTED,
  type DailyRecap,
  type DailyRecapDeleteInput,
  type DailyRecapList,
  type DailyRecapSaveInput,
  THREAD_NOTE_BACKLINKS_MAX,
  THREAD_PIN_EXCERPT_MAX_LENGTH,
  THREAD_PINS_MAX,
  type ThreadMessagePin,
  type ThreadMessagePinRole,
  ThreadNotesError,
  type ThreadNotesPinInput,
  type ThreadNotesSetBodyInput,
  type ThreadNotesSnapshot,
  type ThreadNotesUnpinInput,
} from "@t3tools/contracts/threadNotes";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

export class ThreadNotes extends Context.Service<
  ThreadNotes,
  {
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadNotesSnapshot, ThreadNotesError>;
    readonly setBody: (
      input: ThreadNotesSetBodyInput,
    ) => Effect.Effect<ThreadNotesSnapshot, ThreadNotesError>;
    readonly pin: (
      input: ThreadNotesPinInput,
    ) => Effect.Effect<ThreadNotesSnapshot, ThreadNotesError>;
    readonly unpin: (
      input: ThreadNotesUnpinInput,
    ) => Effect.Effect<ThreadNotesSnapshot, ThreadNotesError>;
    /** Drops a deleted thread's note and pins. */
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void, ThreadNotesError>;
    readonly subscribeRecaps: () => Stream.Stream<DailyRecapList, ThreadNotesError>;
    readonly saveRecap: (input: DailyRecapSaveInput) => Effect.Effect<DailyRecap, ThreadNotesError>;
    readonly deleteRecap: (
      input: DailyRecapDeleteInput,
    ) => Effect.Effect<{ readonly deleted: boolean }, ThreadNotesError>;
  }
>()("t3/threadNotes/ThreadNotes") {}

/** The wiki link another note uses to name this thread, written as clients write it. */
export function wikiLinkTarget(title: string): string {
  return `[[${title.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim()}]]`.toLowerCase();
}

/** One line, at most the stored excerpt length, so the pin list reads without history. */
export function pinExcerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= THREAD_PIN_EXCERPT_MAX_LENGTH
    ? line
    : `${line.slice(0, THREAD_PIN_EXCERPT_MAX_LENGTH - 1).trimEnd()}…`;
}

const storageError = (operation: string, threadId?: ThreadId) => (cause: unknown) =>
  new ThreadNotesError({
    message: `Could not ${operation}.`,
    ...(threadId === undefined ? {} : { threadId }),
    cause,
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // Any note change can add or drop a backlink elsewhere, so every open note rereads its own.
  const noteRevision = yield* SubscriptionRef.make(0);
  const recapRevision = yield* SubscriptionRef.make(0);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const requireThread = Effect.fn("ThreadNotes.requireThread")(function* (threadId: ThreadId) {
    const thread = yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError(storageError("read the thread", threadId)));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new ThreadNotesError({ message: "Thread not found.", threadId });
    }
    return thread;
  });

  const snapshot = Effect.fn("ThreadNotes.snapshot")(function* (threadId: ThreadId) {
    const thread = yield* requireThread(threadId);
    const read = Effect.gen(function* () {
      const notes = yield* sql<{ readonly body: string; readonly updatedAt: string }>`
        SELECT body AS "body", updated_at AS "updatedAt" FROM thread_notes
        WHERE thread_id = ${threadId}`;
      const pins = yield* sql<{
        readonly messageId: string;
        readonly role: ThreadMessagePinRole;
        readonly excerpt: string;
        readonly pinnedAt: string;
      }>`
        SELECT message_id AS "messageId", role AS "role", excerpt AS "excerpt",
          pinned_at AS "pinnedAt"
        FROM thread_message_pins WHERE thread_id = ${threadId}
        ORDER BY pinned_at, rowid`;
      const linking =
        wikiLinkTarget(thread.title) === "[[]]"
          ? []
          : yield* sql<{ readonly threadId: string }>`
              SELECT thread_id AS "threadId" FROM thread_notes
              WHERE thread_id != ${threadId}
                AND instr(lower(body), ${wikiLinkTarget(thread.title)}) > 0
              ORDER BY updated_at DESC
              LIMIT ${THREAD_NOTE_BACKLINKS_MAX}`;
      return { note: notes[0], pins, linking };
    }).pipe(Effect.mapError(storageError("read the thread notes", threadId)));
    const { note, pins, linking } = yield* read;
    const titles =
      linking.length === 0
        ? {}
        : yield* projections
            .getThreadTitles(linking.map((row) => ThreadId.make(row.threadId)))
            .pipe(Effect.mapError(storageError("read linking threads", threadId)));
    return {
      threadId,
      body: note?.body ?? "",
      updatedAt: note?.updatedAt ?? null,
      pins: pins.map((pin): ThreadMessagePin => ({
        messageId: MessageId.make(pin.messageId),
        role: pin.role,
        excerpt: pin.excerpt,
        pinnedAt: pin.pinnedAt,
      })),
      backlinks: linking.flatMap((row) => {
        const title = titles[ThreadId.make(row.threadId)];
        return title === undefined ? [] : [{ threadId: ThreadId.make(row.threadId), title }];
      }),
    } satisfies ThreadNotesSnapshot;
  });

  const changed = SubscriptionRef.update(noteRevision, (revision) => revision + 1);

  const subscribe = (threadId: ThreadId) =>
    SubscriptionRef.changes(noteRevision).pipe(
      Stream.mapEffect(() => snapshot(threadId)),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    );

  const setBody = Effect.fn("ThreadNotes.setBody")(function* (input: ThreadNotesSetBodyInput) {
    yield* requireThread(input.threadId);
    const updatedAt = yield* nowIso;
    yield* (
      input.body.trim().length === 0
        ? sql`DELETE FROM thread_notes WHERE thread_id = ${input.threadId}`
        : sql`
            INSERT INTO thread_notes (thread_id, body, updated_at)
            VALUES (${input.threadId}, ${input.body}, ${updatedAt})
            ON CONFLICT (thread_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`
    ).pipe(Effect.mapError(storageError("save the note", input.threadId)));
    yield* changed;
    return yield* snapshot(input.threadId);
  });

  const pin = Effect.fn("ThreadNotes.pin")(function* (input: ThreadNotesPinInput) {
    yield* requireThread(input.threadId);
    const pinnedAt = yield* nowIso;
    const inserted = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [count] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM thread_message_pins
          WHERE thread_id = ${input.threadId} AND message_id != ${input.messageId}`;
          if ((count?.count ?? 0) >= THREAD_PINS_MAX) return false;
          yield* sql`
          INSERT INTO thread_message_pins (thread_id, message_id, role, excerpt, pinned_at)
          VALUES (${input.threadId}, ${input.messageId}, ${input.role},
            ${pinExcerpt(input.excerpt)}, ${pinnedAt})
          ON CONFLICT (thread_id, message_id) DO UPDATE SET excerpt = excluded.excerpt`;
          return true;
        }),
      )
      .pipe(Effect.mapError(storageError("pin the message", input.threadId)));
    if (!inserted) {
      return yield* new ThreadNotesError({
        message: `A thread keeps at most ${THREAD_PINS_MAX} pinned messages. Unpin one first.`,
        threadId: input.threadId,
      });
    }
    yield* changed;
    return yield* snapshot(input.threadId);
  });

  const unpin = Effect.fn("ThreadNotes.unpin")(function* (input: ThreadNotesUnpinInput) {
    yield* requireThread(input.threadId);
    yield* sql`
      DELETE FROM thread_message_pins
      WHERE thread_id = ${input.threadId} AND message_id = ${input.messageId}`.pipe(
      Effect.mapError(storageError("unpin the message", input.threadId)),
    );
    yield* changed;
    return yield* snapshot(input.threadId);
  });

  const forgetThread = Effect.fn("ThreadNotes.forgetThread")(function* (threadId: ThreadId) {
    yield* sql
      .withTransaction(
        Effect.all([
          sql`DELETE FROM thread_notes WHERE thread_id = ${threadId}`,
          sql`DELETE FROM thread_message_pins WHERE thread_id = ${threadId}`,
        ]),
      )
      .pipe(Effect.mapError(storageError("remove the thread notes", threadId)));
    yield* changed;
  });

  const listRecaps = sql<{
    readonly day: string;
    readonly title: string;
    readonly markdown: string;
    readonly threadCount: number;
    readonly savedAt: string;
  }>`
    SELECT day AS "day", title AS "title", markdown AS "markdown",
      thread_count AS "threadCount", saved_at AS "savedAt"
    FROM daily_recaps ORDER BY day DESC LIMIT ${DAILY_RECAPS_LISTED}`.pipe(
    Effect.map((recaps): DailyRecapList => ({ recaps })),
    Effect.mapError(storageError("read the daily recaps")),
  );

  const subscribeRecaps = () =>
    SubscriptionRef.changes(recapRevision).pipe(
      Stream.mapEffect(() => listRecaps),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    );

  const saveRecap = Effect.fn("ThreadNotes.saveRecap")(function* (input: DailyRecapSaveInput) {
    const recap: DailyRecap = { ...input, savedAt: yield* nowIso };
    yield* sql`
      INSERT INTO daily_recaps (day, title, markdown, thread_count, saved_at)
      VALUES (${recap.day}, ${recap.title}, ${recap.markdown}, ${recap.threadCount}, ${recap.savedAt})
      ON CONFLICT (day) DO UPDATE SET title = excluded.title, markdown = excluded.markdown,
        thread_count = excluded.thread_count, saved_at = excluded.saved_at`.pipe(
      Effect.mapError(storageError("save the daily recap")),
    );
    yield* SubscriptionRef.update(recapRevision, (revision) => revision + 1);
    return recap;
  });

  const deleteRecap = Effect.fn("ThreadNotes.deleteRecap")(function* (
    input: DailyRecapDeleteInput,
  ) {
    const deleted = yield* sql<{ readonly day: string }>`
      DELETE FROM daily_recaps WHERE day = ${input.day} RETURNING day AS "day"`.pipe(
      Effect.mapError(storageError("delete the daily recap")),
    );
    yield* SubscriptionRef.update(recapRevision, (revision) => revision + 1);
    return { deleted: deleted.length > 0 };
  });

  return ThreadNotes.of({
    subscribe,
    setBody,
    pin,
    unpin,
    forgetThread,
    subscribeRecaps,
    saveRecap,
    deleteRecap,
  });
});

export const layer = Layer.effect(ThreadNotes, make);

/** Deleting a thread takes its note and pins with it. */
export const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const notes = yield* ThreadNotes;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "thread.deleted"
          ? notes
              .forgetThread(event.threadId)
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("thread notes cleanup skipped", { cause }),
                ),
              )
          : Effect.void,
      ),
    );
  }),
);
