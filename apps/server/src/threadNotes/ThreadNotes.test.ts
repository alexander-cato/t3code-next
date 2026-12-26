import { expect, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadNotes from "./ThreadNotes.ts";
import { EventId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { THREAD_PINS_MAX } from "@t3tools/contracts/threadNotes";

const alpha = ThreadId.make("thread:alpha");
const beta = ThreadId.make("thread:beta");
const gone = ThreadId.make("thread:gone");

const { layerAll } = makePersistenceLayers();
const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threads = [
      makeThread(alpha, now, { title: "Release plan" }),
      makeThread(beta, now, { title: "Retro notes" }),
      makeThread(gone, now, { title: "Gone", deletedAt: now }),
    ];
    yield* events.write({
      events: threads.map((thread) => ({
        id: EventId.make(`event:${thread.id}`),
        type: "thread.created" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      })),
    });
  }),
).pipe(Layer.provideMerge(ThreadNotes.layer), Layer.provide(layerAll));

const latest = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const notes = yield* ThreadNotes.ThreadNotes;
    const [snapshot] = yield* Stream.runCollect(notes.subscribe(threadId).pipe(Stream.take(1)));
    return snapshot!;
  });

it.effect("saves a note, lists backlinks from other notes, and clears an empty note", () =>
  Effect.gen(function* () {
    const notes = yield* ThreadNotes.ThreadNotes;
    const saved = yield* notes.setBody({ threadId: alpha, body: "Ship Friday." });
    expect(saved.body).toBe("Ship Friday.");
    expect(saved.updatedAt).not.toBeNull();

    yield* notes.setBody({ threadId: beta, body: "Follow up on [[release PLAN]] tomorrow." });
    expect((yield* latest(alpha)).backlinks).toEqual([{ threadId: beta, title: "Retro notes" }]);
    expect((yield* latest(beta)).backlinks).toEqual([]);
    // Clients drop brackets a link cannot hold, so the server looks for the same text.
    expect(ThreadNotes.wikiLinkTarget(" Fix [auth]  flow ")).toBe("[[fix auth flow]]");

    const cleared = yield* notes.setBody({ threadId: alpha, body: "  " });
    expect(cleared).toMatchObject({ body: "", updatedAt: null });
  }).pipe(Effect.provide(layer)),
);

it.effect("pins messages once each, keeps the oldest first, and caps the list", () =>
  Effect.gen(function* () {
    const notes = yield* ThreadNotes.ThreadNotes;
    yield* notes.pin({
      threadId: alpha,
      messageId: MessageId.make("message:1"),
      role: "assistant",
      excerpt: `Line one\n\nline two ${"x".repeat(400)}`,
    });
    const repinned = yield* notes.pin({
      threadId: alpha,
      messageId: MessageId.make("message:1"),
      role: "assistant",
      excerpt: "Edited",
    });
    expect(repinned.pins).toHaveLength(1);
    expect(repinned.pins[0]!.excerpt).toBe("Edited");
    expect(ThreadNotes.pinExcerpt(`Line one\n\nline two ${"x".repeat(400)}`)).toMatch(
      /^Line one line two x+…$/,
    );

    for (let index = 2; index <= THREAD_PINS_MAX; index++) {
      yield* notes.pin({
        threadId: alpha,
        messageId: MessageId.make(`message:${index}`),
        role: "user",
        excerpt: `Message ${index}`,
      });
    }
    const overLimit = yield* notes
      .pin({
        threadId: alpha,
        messageId: MessageId.make("message:extra"),
        role: "user",
        excerpt: "",
      })
      .pipe(Effect.flip);
    expect(overLimit.message).toContain(`${THREAD_PINS_MAX}`);

    const unpinned = yield* notes.unpin({
      threadId: alpha,
      messageId: MessageId.make("message:1"),
    });
    expect(unpinned.pins).toHaveLength(THREAD_PINS_MAX - 1);
    expect(unpinned.pins[0]!.messageId).toBe("message:2");
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses deleted threads and forgets a thread's note and pins", () =>
  Effect.gen(function* () {
    const notes = yield* ThreadNotes.ThreadNotes;
    const refused = yield* notes.setBody({ threadId: gone, body: "Hello" }).pipe(Effect.flip);
    expect(refused.message).toBe("Thread not found.");

    yield* notes.setBody({ threadId: alpha, body: "Keep" });
    yield* notes.pin({
      threadId: alpha,
      messageId: MessageId.make("message:1"),
      role: "user",
      excerpt: "Hi",
    });
    yield* notes.forgetThread(alpha);
    expect(yield* latest(alpha)).toMatchObject({ body: "", pins: [] });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps one recap per day, newest day first, and deletes by day", () =>
  Effect.gen(function* () {
    const notes = yield* ThreadNotes.ThreadNotes;
    const recap = { title: "Recap", markdown: "# Recap", threadCount: 2 };
    yield* notes.saveRecap({ ...recap, day: "2026-11-27" });
    yield* notes.saveRecap({ ...recap, day: "2026-11-28" });
    yield* notes.saveRecap({ ...recap, day: "2026-11-27", markdown: "# Replaced" });
    const [list] = yield* Stream.runCollect(notes.subscribeRecaps().pipe(Stream.take(1)));
    expect(list!.recaps.map((entry) => [entry.day, entry.markdown])).toEqual([
      ["2026-11-28", "# Recap"],
      ["2026-11-27", "# Replaced"],
    ]);
    expect(yield* notes.deleteRecap({ day: "2026-11-28" })).toEqual({ deleted: true });
    expect(yield* notes.deleteRecap({ day: "2026-11-28" })).toEqual({ deleted: false });
  }).pipe(Effect.provide(layer)),
);
