import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, TextGenerationError, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Briefs from "./OrchestratorBriefs.ts";
import { OrchestratorStore } from "./OrchestratorStore.ts";

const projectId = ProjectId.make("project:acme");
const chat = ThreadId.make("thread:login");

it("links only the chats a brief was given", () => {
  const chats = [{ id: chat, title: "Fix login" }];
  expect(Briefs.linkCitedChats("Login is fixed [C1, C9]. Other [C9].", chats)).toBe(
    "Login is fixed [Fix login](t3-thread://v1/thread:login). Other.",
  );
});

it.effect(
  "rewrites a brief only when the project's chats changed, and keeps the old on failure",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-brief-test-" });
      const prompts = yield* Queue.unbounded<string>();
      let run = "run:1";
      let chats = [chat, ThreadId.make("thread:search")];
      let reply: Effect.Effect<string, TextGenerationError> =
        Effect.succeed("Login is fixed [C1].");

      const layer = () =>
        Briefs.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(OrchestratorStore)({
                orchestrators: Effect.succeed([]),
                listedAgents: Effect.succeed([]),
                directory: () => directory,
                globalDirectory: directory,
                projectChats: (_, settled) => Effect.sync(() => (settled ? chats : [])),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.sync(() => ({
                    ...liveThreadShell(id, { activeRunId: null }),
                    title: "Fix login",
                    status: "completed",
                    settledOverride: "settled",
                    latestRunId: RunId.make(run),
                    updatedAt: DateTime.makeUnsafe(0),
                  })),
                getThreadRecords: (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id))),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: (id) =>
                  Effect.succeedSome({
                    id,
                    title: "Acme",
                    workspaceRoot: "/projects/acme",
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    deletedAt: null,
                  }),
              }),
              ServerSettings.layerTest(),
              Layer.mock(TextGeneration.TextGeneration)({
                generateBrief: ({ prompt }) =>
                  Queue.offer(prompts, prompt).pipe(Effect.andThen(Effect.suspend(() => reply))),
              }),
            ),
          ),
        );
      const next = (
        accept: (brief: { readonly status: string; readonly text: string | null }) => boolean,
      ) =>
        Effect.flatMap(Briefs.OrchestratorBriefs, (briefs) =>
          briefs.watch(projectId).pipe(Stream.filter(accept), Stream.take(1), Stream.runCollect),
        ).pipe(Effect.map((seen) => seen[0]));

      yield* Effect.gen(function* () {
        const first = yield* next((brief) => brief.text !== null);
        expect(first?.text).toContain("Login is fixed [Fix login](t3-thread://");
        expect(yield* Queue.take(prompts)).toContain("closed: by the user");
        expect(yield* Queue.size(prompts)).toBe(0);
      }).pipe(Effect.provide(layer(), { local: true }));

      // A restarted server shows the saved brief without writing it again, nor do two chats that
      // swapped places change it.
      chats = chats.toReversed();
      yield* Effect.gen(function* () {
        const service = yield* Briefs.OrchestratorBriefs;
        yield* service.watch(projectId).pipe(Stream.runDrain, Effect.forkChild);
        expect((yield* next(() => true))?.text).toContain("Login is fixed");
        yield* TestClock.adjust("20 seconds");
        expect(yield* Queue.size(prompts)).toBe(0);
        run = "run:2";
        reply = Effect.fail(
          new TextGenerationError({ operation: "generateBrief", detail: "busy" }),
        );
        yield* TestClock.adjust("20 seconds");
        expect(yield* Queue.size(prompts)).toBe(0);
        yield* TestClock.adjust("15 minutes");
        const failed = yield* next((brief) => brief.status === "failed");
        expect(failed?.text).toContain("Login is fixed");
        expect(yield* Queue.size(prompts)).toBe(1);

        reply = Effect.succeed("Login shipped.");
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(prompts)).toBe(1);
        yield* next(() => true);
        yield* TestClock.adjust("15 minutes");
        expect((yield* next((brief) => brief.text === "Login shipped."))?.status).toBe("current");
      }).pipe(Effect.provide(layer(), { local: true }));
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);
