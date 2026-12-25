import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Todos from "./Todos.ts";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TodoId, TODOS_DONE_LISTED } from "@t3tools/contracts/todos";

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
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:app");
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'app', '/app', '[]', '2026-01-01', '2026-01-01')`;
    const created = yield* todos.create({ title: "Write release notes" });
    expect(created).toMatchObject({
      notes: "",
      priority: "none",
      status: "backlog",
      dueDate: null,
      threadId: null,
      completedAt: null,
    });

    yield* todos.update({ id: created.id, projectId });
    const linked = yield* todos.startChat({ id: created.id, threadId: thread });
    expect(linked.chat).toBe("claimed");
    const delegated = yield* todos.update({
      id: created.id,
      dueDate: "2026-12-10",
      status: "in_progress",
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
        notesPreview: "Ship it",
      }),
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads an impossible due day written before validation as no day", () =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const sql = yield* SqlClient.SqlClient;
    const { id } = yield* todos.create({ title: "Dated", dueDate: "2026-12-10" });
    yield* sql`UPDATE todos SET due_date = '2026-13-40' WHERE todo_id = ${id}`;
    expect((yield* listed()).todos).toEqual([expect.objectContaining({ id, dueDate: null })]);
    expect((yield* todos.get({ id })).dueDate).toBeNull();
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
    expect(longer.todos.at(-1)?.id).toBe(oldest.id);
  }).pipe(Effect.provide(layer)),
);

it.effect("gives a to-do one chat, whichever device asks, until that chat is gone", () =>
  Effect.gen(function* () {
    const todos = yield* Todos.Todos;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:app");
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'app', '/app', '[]', '2026-01-01', '2026-01-01')`;
    const { id } = yield* todos.create({ title: "Delegate", notes: "Details", projectId });
    const [desktop, phone, next] = ["desktop", "phone", "next"].map((name) =>
      ThreadId.make(`thread:${name}`),
    ) as [ThreadId, ThreadId, ThreadId];

    expect(yield* todos.startChat({ id, threadId: desktop })).toMatchObject({
      chat: "claimed",
      todo: { threadId: desktop, status: "in_progress", notes: "Details" },
    });
    // The other device cannot see that draft, so it must ask before replacing it.
    expect(yield* todos.startChat({ id, threadId: phone })).toMatchObject({
      chat: "unsent",
      todo: { threadId: desktop },
    });
    expect(yield* todos.startChat({ id, threadId: phone, replaceThreadId: desktop })).toMatchObject(
      { chat: "claimed", todo: { threadId: phone } },
    );

    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, payload_json)
      VALUES (${phone}, ${projectId}, 'Delegate', 'codex', 'full-access', 'default',
        '2026-01-01', '2026-01-01', '2026-01-02', '{}')`;
    expect(yield* todos.startChat({ id, threadId: next, replaceThreadId: phone })).toMatchObject({
      chat: "exists",
      todo: { threadId: phone },
    });

    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-03'`;
    expect(yield* todos.startChat({ id, threadId: next })).toMatchObject({
      chat: "claimed",
      todo: { threadId: next },
    });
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
