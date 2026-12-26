import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { importHubs } from "./hubImport.ts";
import { digest } from "./OrchestratorContext.ts";

it.live("copies an old orchestrator's memory, library and waiting tasks once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-import-" });
    const directory = (id: string) => path.join(stateDir, "orchestrators", id);

    for (const projectId of ["project", "empty"]) {
      const config = { projectId, instructions: projectId === "empty" ? "" : "Use pnpm." };
      yield* sql`INSERT INTO coordinator_hubs VALUES (${`orchestrator:${projectId}`}, ${JSON.stringify(config)})`;
    }
    for (const [key, state, runId] of [
      ["Waiting", "queued", null],
      ["Started", "working", "run"],
      ["Dropped", "cancelled", null],
    ] as const) {
      const task = JSON.stringify({ title: key, prompt: `Do ${key}`, runId });
      yield* sql`
        INSERT INTO coordinator_hub_tasks (coordinator_thread_id, task_key, state, task)
        VALUES ('orchestrator:project', ${key}, ${state}, ${task})
      `;
    }
    const checkout = path.join(stateDir, "checkout");
    const repository = path.join(stateDir, "project-libraries", digest("project"));
    yield* fs.makeDirectory(path.dirname(repository));
    const git = (...args: ReadonlyArray<string>) =>
      spawner
        .exitCode(ChildProcess.make("git", args, { cwd: stateDir, extendEnv: true }))
        .pipe(Effect.map((code) => expect(Number(code)).toBe(0)));
    yield* git("init", "-q", "-b", "library", checkout);
    yield* fs.writeFileString(path.join(checkout, "MEMORY.md"), "Run the setup script first.\n");
    yield* fs.writeFileString(path.join(checkout, "release.md"), "Tag, then push.\n");
    yield* git("-C", checkout, "add", ".");
    const author = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
    yield* git("-C", checkout, ...author, "-c", "commit.gpgsign=false", "commit", "-qm", "notes");
    yield* git("clone", "-q", "--bare", checkout, repository);

    yield* importHubs(stateDir, directory);
    const read = (name: string) => fs.readFileString(path.join(directory("project"), name));
    expect(yield* read("preferences.md")).toBe("Use pnpm.");
    expect(yield* read("workflows/release.md")).toBe("Tag, then push.\n");
    const notes = yield* read("notes.md");
    expect(notes).toContain("Run the setup script first.");
    expect(notes).toContain("## Waiting\n\nDo Waiting");
    expect(notes).not.toMatch(/Started|Dropped/);
    expect(yield* fs.readDirectory(path.join(stateDir, "orchestrators"))).toEqual(["project"]);

    yield* fs.writeFileString(path.join(directory("project"), "notes.md"), "Edited");
    yield* importHubs(stateDir, directory);
    expect(yield* read("notes.md")).toBe("Edited");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);
