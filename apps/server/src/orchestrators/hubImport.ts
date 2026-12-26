import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import { digest } from "./OrchestratorContext.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

const git = Effect.fn("hubImport.git")(function* (repository: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = yield* spawner.spawn(
    ChildProcess.make("git", [`--git-dir=${repository}`, ...args], { extendEnv: true }),
  );
  const [output, , code] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(command.stdout)),
      Stream.runDrain(command.stderr),
      command.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return Number(code) === 0 ? output : yield* Effect.die(new Error(`git ${args[0]} failed`));
}, Effect.scoped);

/**
 * Orchestrators used to keep instructions and a task queue in SQL, and memory and library notes in
 * a Git repository per project. Copies what is there into a project's shared folder, unless it has
 * one. A failed project is tried again on the next start.
 */
export const importHubs = Effect.fn("hubImport.importHubs")(
  function* (stateDir: string, directory: (projectId: ProjectId) => string) {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hubs = yield* sql<{
      readonly id: string;
      readonly projectId: ProjectId;
      readonly instructions: string | null;
    }>`
    SELECT thread_id AS id, json_extract(config, '$.projectId') AS projectId,
           json_extract(config, '$.instructions') AS instructions
    FROM coordinator_hubs
    WHERE thread_id LIKE 'orchestrator:%' AND json_extract(config, '$.projectId') IS NOT NULL
  `;
    const importHub = Effect.fnUntraced(function* (hub: (typeof hubs)[number]) {
      const root = directory(hub.projectId);
      if (yield* fs.exists(root)) return;
      const files = new Map<string, string>();
      if (hub.instructions?.trim()) files.set("preferences.md", hub.instructions);

      const notes: string[] = [];
      const repository = path.join(stateDir, "project-libraries", digest(hub.projectId));
      if (yield* fs.exists(repository)) {
        // The repository is created before its first commit.
        const ref = yield* git(repository, ["for-each-ref", "refs/heads/library"]);
        const names =
          ref === "" ? "" : yield* git(repository, ["ls-tree", "--name-only", "-z", "library"]);
        for (const name of names.split("\0").filter(Boolean)) {
          const text = yield* git(repository, ["show", `library:${name}`]);
          if (text.trim() === "") continue;
          if (name === "MEMORY.md") notes.push(text.trim());
          else files.set(path.join("workflows", path.basename(name)), text);
        }
      }
      const tasks = yield* sql<{ readonly title: string; readonly prompt: string }>`
      SELECT json_extract(task, '$.title') AS title, json_extract(task, '$.prompt') AS prompt
      FROM coordinator_hub_tasks
      WHERE coordinator_thread_id = ${hub.id} AND json_extract(task, '$.runId') IS NULL
        AND state IN ('todo', 'queued', 'dispatching', 'waiting_on_user')
      ORDER BY ordinal
    `;
      if (tasks.length > 0) {
        notes.push(
          "# Not started\n\nFrom the old task queue. Ask the user before starting these.",
          ...tasks.map(({ title, prompt }) => `## ${title}\n\n${prompt}`),
        );
      }
      if (notes.length > 0) files.set("notes.md", `${notes.join("\n\n")}\n`);
      if (files.size === 0) return;

      yield* fs.makeDirectory(path.dirname(root), { recursive: true });
      // Renamed into place, so a crash leaves no half-copied folder that looks done.
      const draft = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(root),
        prefix: ".import-",
      });
      const folder = path.join(draft, "folder");
      for (const [name, text] of files) {
        const file = path.join(folder, name);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, text);
      }
      yield* fs.rename(folder, root);
    }, Effect.scoped);
    yield* Effect.forEach(
      hubs,
      (hub) =>
        importHub(hub).pipe(
          Effect.timeout("15 seconds"),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not import an orchestrator's old notes", { cause }),
          ),
        ),
      { discard: true },
    );
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read the old orchestrators", { cause }),
  ),
);
