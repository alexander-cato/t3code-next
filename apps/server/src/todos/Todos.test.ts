import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, TodoId, TODOS_DONE_LISTED } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Todos from "./Todos.ts";

const thread = ThreadId.make("thread:delegated");

const layer = Todos.layer.pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

const listed = (doneLimit?: number) =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const [list] = yield* todos
      .subscribe(doneLimit === undefined ? {} : { doneLimit })
      .pipe(Stream.take(1), Stream.runCollect);
    return list!;
  });

it.effect("keeps a to-do through edits, completion, reopening, unlinking and deletion", () =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const created = yield* todos.create({ title: "Write release notes" });
    expect(created).toMatchObject({
      notes: "",
      priority: "none",
      status: "backlog",
      dueDate: null,
      threadId: null,
      completedAt: null,
    });

    const delegated = yield* todos.update({
      id: created.id,
      dueDate: "2026-12-10",
      status: "in_progress",
      threadId: thread,
    });
    expect(delegated).toMatchObject({ title: "Write release notes", dueDate: "2026-12-10" });

    const done = yield* todos.update({ id: created.id, status: "done" });
    expect(done.completedAt).not.toBeNull();
    const reopened = yield* todos.update({ id: created.id, status: "backlog", dueDate: null });
    expect(reopened).toMatchObject({ completedAt: null, dueDate: null, threadId: thread });

    // A deleted chat leaves its to-do in place, no longer linked.
    yield* todos.forgetThread(thread);
    expect((yield* listed()).todos).toEqual([
      expect.objectContaining({ id: created.id, threadId: null }),
    ]);

    expect(yield* todos.remove({ id: created.id })).toEqual({ deleted: true });
    expect(yield* todos.remove({ id: created.id })).toEqual({ deleted: false });
    expect(yield* listed()).toEqual({ todos: [], doneTotal: 0 });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps every field when edits to one to-do overlap", () =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const { id } = yield* todos.create({ title: "Draft" });
    yield* Effect.all(
      [
        todos.update({ id, title: "Final" }),
        todos.update({ id, status: "review" }),
        todos.update({ id, priority: "high" }),
        todos.update({ id, notes: "Ship it" }),
      ],
      { concurrency: "unbounded" },
    );
    expect((yield* listed()).todos).toEqual([
      expect.objectContaining({
        title: "Final",
        status: "review",
        priority: "high",
        notes: "Ship it",
      }),
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("counts finished to-dos past the listed ones and lists them on request", () =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const oldest = yield* todos.create({ title: "Oldest", status: "done" });
    for (let index = 0; index < TODOS_DONE_LISTED; index++) {
      yield* TestClock.adjust("1 second");
      yield* todos.create({ title: `Finished ${index}`, status: "done" });
    }
    const first = yield* listed();
    expect(first.doneTotal).toBe(TODOS_DONE_LISTED + 1);
    expect(first.todos).toHaveLength(TODOS_DONE_LISTED);
    expect(first.todos.map((todo) => todo.id)).not.toContain(oldest.id);

    const longer = yield* listed(TODOS_DONE_LISTED * 2);
    expect(longer.todos.at(-1)).toEqual(oldest);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses an unknown project or to-do", () =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const unknownProject = yield* todos
      .create({ title: "Elsewhere", projectId: ProjectId.make("project:missing") })
      .pipe(Effect.flip);
    expect(unknownProject.message).toBe("Project project:missing was not found.");
    const unknownTodo = yield* todos
      .update({ id: TodoId.make("todo:missing"), status: "done" })
      .pipe(Effect.flip);
    expect(unknownTodo.message).toBe("To-do not found.");
  }).pipe(Effect.provide(layer)),
);
