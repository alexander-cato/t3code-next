import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as Todos from "../../../todos/Todos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as TodosHandlers from "./handlers.ts";
import { TodosToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:todos");

const agent: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:todos"),
  requestNamespace: "provider:todos",
  thread: {
    threadId,
    providerSessionId: "provider:todos",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const layer = McpToolAccess.HandlersLayer.layer(TodosHandlers.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, agent),
      liveThreadsLayer,
      Todos.layer.pipe(
        Layer.provide(ProjectStore.layer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Sqlite.layerMemory),
      ),
    ),
  ),
);

const call = <Name extends keyof typeof TodosToolkit.tools>(name: Name, params: unknown) =>
  Effect.gen(function* () {
    const toolkit = yield* TodosToolkit;
    const results = yield* toolkit
      .handle(name, params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return results.at(-1)!;
  });

it.effect("an agent adds, moves, lists and deletes the user's to-dos", () =>
  Effect.gen(function* () {
    for (const refused of [
      { notes: "No title" },
      { title: "No such day", dueDate: "2026-02-30" },
    ]) {
      expect((yield* call("t3_todo_save", refused)).isFailure).toBe(true);
    }

    const created = (yield* call("t3_todo_save", { title: "File the flaky test" })).result as {
      id: string;
    };
    yield* call("t3_todo_save", { id: created.id, status: "in_progress" });
    yield* call("t3_todo_save", { title: "Unrelated" });

    const listed = (yield* call("t3_todos_list", { status: "in_progress" })).result;
    expect(listed).toEqual({
      todos: [expect.objectContaining({ title: "File the flaky test", status: "in_progress" })],
      doneTotal: 0,
    });
    expect((yield* call("t3_todo_delete", { id: created.id })).result).toEqual({ deleted: true });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "work from a linked environment sees none of the user's to-dos, even at full access",
  () =>
    Effect.gen(function* () {
      yield* call("t3_todo_save", { title: "Book the dentist" });
      const listed = yield* call("t3_todos_list", {}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...agent,
          thread: undefined,
          client: { sessionId: "link", label: "laptop", access: "full-access", linked: true },
        }),
      );
      expect(listed.result).toMatchObject({ code: "capability_denied" });
    }).pipe(Effect.provide(layer)),
);
