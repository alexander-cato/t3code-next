import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, ThreadId } from "./baseSchemas.ts";

/**
 * Thread notes, pinned messages and daily recaps live beside orchestration, not in it: they are
 * the user's annotations, so they never reach a provider or the shell stream every client syncs.
 */
export const THREAD_NOTE_MAX_LENGTH = 20_000;
export const THREAD_PIN_EXCERPT_MAX_LENGTH = 280;
export const THREAD_PINS_MAX = 50;
export const THREAD_PIN_INPUT_MAX_LENGTH = 2_000;
export const THREAD_NOTE_BACKLINKS_MAX = 20;
export const DAILY_RECAP_MAX_LENGTH = 40_000;
export const DAILY_RECAPS_LISTED = 30;

export const ThreadNoteBody = Schema.String.check(Schema.isMaxLength(THREAD_NOTE_MAX_LENGTH));

export const ThreadMessagePinRole = Schema.Literals(["user", "assistant"]);
export type ThreadMessagePinRole = typeof ThreadMessagePinRole.Type;

export const ThreadMessagePin = Schema.Struct({
  messageId: MessageId,
  role: ThreadMessagePinRole,
  /** The start of the message when it was pinned, so the list reads without loading history. */
  excerpt: Schema.String.check(Schema.isMaxLength(THREAD_PIN_EXCERPT_MAX_LENGTH)),
  pinnedAt: IsoDateTime,
});
export type ThreadMessagePin = typeof ThreadMessagePin.Type;

/** Another thread whose note links here with `[[title]]`. */
export const ThreadNoteBacklink = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
});
export type ThreadNoteBacklink = typeof ThreadNoteBacklink.Type;

export const ThreadNotesSnapshot = Schema.Struct({
  threadId: ThreadId,
  body: Schema.String,
  /** Null until the note is first saved. */
  updatedAt: Schema.NullOr(IsoDateTime),
  /** Oldest pin first, the order messages appear in the thread. */
  pins: Schema.Array(ThreadMessagePin),
  backlinks: Schema.Array(ThreadNoteBacklink),
});
export type ThreadNotesSnapshot = typeof ThreadNotesSnapshot.Type;

export const ThreadNotesSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type ThreadNotesSubscribeInput = typeof ThreadNotesSubscribeInput.Type;

export const ThreadNotesSetBodyInput = Schema.Struct({
  threadId: ThreadId,
  body: ThreadNoteBody,
});
export type ThreadNotesSetBodyInput = typeof ThreadNotesSetBodyInput.Type;

export const ThreadNotesPinInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  role: ThreadMessagePinRole,
  /** The message text, or its start; the server keeps one line of it. */
  excerpt: Schema.String.check(Schema.isMaxLength(THREAD_PIN_INPUT_MAX_LENGTH)),
});
export type ThreadNotesPinInput = typeof ThreadNotesPinInput.Type;

export const ThreadNotesUnpinInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export type ThreadNotesUnpinInput = typeof ThreadNotesUnpinInput.Type;

export class ThreadNotesError extends Schema.TaggedError<ThreadNotesError>()("ThreadNotesError", {
  message: Schema.String,
  threadId: Schema.optional(ThreadId),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A calendar day in the saving client's time zone, `YYYY-MM-DD`. */
export const DailyRecapDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export type DailyRecapDay = typeof DailyRecapDay.Type;

/** One saved recap per environment and day; saving the day again replaces it. */
export const DailyRecap = Schema.Struct({
  day: DailyRecapDay,
  title: Schema.String.check(Schema.isMaxLength(200)),
  markdown: Schema.String.check(Schema.isMaxLength(DAILY_RECAP_MAX_LENGTH)),
  threadCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  savedAt: IsoDateTime,
});
export type DailyRecap = typeof DailyRecap.Type;

export const DailyRecapsSubscribeInput = Schema.Struct({});
export const DailyRecapList = Schema.Struct({
  /** Newest day first, at most `DAILY_RECAPS_LISTED`. */
  recaps: Schema.Array(DailyRecap),
});
export type DailyRecapList = typeof DailyRecapList.Type;

export const DailyRecapSaveInput = Schema.Struct({
  day: DailyRecapDay,
  title: DailyRecap.fields.title,
  markdown: DailyRecap.fields.markdown,
  threadCount: DailyRecap.fields.threadCount,
});
export type DailyRecapSaveInput = typeof DailyRecapSaveInput.Type;

export const DailyRecapDeleteInput = Schema.Struct({ day: DailyRecapDay });
export type DailyRecapDeleteInput = typeof DailyRecapDeleteInput.Type;

export const DailyRecapDeleteResult = Schema.Struct({ deleted: Schema.Boolean });
