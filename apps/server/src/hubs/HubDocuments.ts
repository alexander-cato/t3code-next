import {
  HubError,
  type HubDocument,
  type HubDocumentAction,
  type HubDocumentResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const MEMORY_FILE = "MEMORY.md";

const fileOf = (document: HubDocument) =>
  document.kind === "memory" ? MEMORY_FILE : `${document.name}.md`;

const digest = (text: string) =>
  Effect.promise(async () => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Buffer.from(bytes).toString("hex");
  });

/** A project's MEMORY.md and Library notes, versioned in the server's state, not the checkout. */
export const access = Effect.fn("HubDocuments.access")(function* (
  stateDir: string,
  projectId: ProjectId,
  change: HubDocumentAction,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = (file: string) =>
    fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const repository = path.join(stateDir, "project-libraries", yield* digest(projectId));
  const ref = "refs/heads/library";
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [searchPath, systemRoot] = yield* Effect.all([
    Config.option(Config.String("PATH")),
    Config.option(Config.String("SystemRoot")),
  ]);
  const git = Effect.fn("HubDocuments.git")(function* (
    gitDir: string,
    args: ReadonlyArray<string>,
    stdin?: string,
    allowedExit = 0,
  ) {
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const command = yield* spawner.spawn(
          ChildProcess.make(
            "git",
            [
              `--git-dir=${gitDir}`,
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "user.name=Project orchestrator",
              "-c",
              "user.email=orchestrator@localhost",
              ...args,
            ],
            {
              cwd: stateDir,
              env: {
                PATH: Option.getOrUndefined(searchPath),
                SystemRoot: Option.getOrUndefined(systemRoot),
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_TERMINAL_PROMPT: "0",
              },
              ...(stdin === undefined ? {} : { stdin: Stream.encodeText(Stream.make(stdin)) }),
            },
          ),
        );
        const [output, stderr, code] = yield* Effect.all(
          [
            Stream.runFold(
              Stream.decodeText(command.stdout),
              () => "",
              (a, b) => a + b,
            ),
            Stream.runFold(
              Stream.decodeText(command.stderr),
              () => "",
              (a, b) => a + b,
            ),
            command.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { output, stderr, code };
      }),
    ).pipe(Effect.timeout("15 seconds"));
    if (result.code !== 0 && result.code !== allowedExit) {
      yield* Effect.logWarning("project library Git command failed", {
        code: result.code,
        stderr: result.stderr,
      });
      return yield* new HubError({ message: "Could not update the project library repository." });
    }
    return result;
  });

  const ensureRepository = Effect.fn("HubDocuments.ensureRepository")(function* () {
    const existing = yield* stat(repository);
    if (existing?.type === "Directory") return;
    if (existing !== null)
      return yield* new HubError({ message: "The project library repository is invalid." });
    const parent = path.dirname(repository);
    yield* fs.makeDirectory(parent, { recursive: true });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const temp = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".hub-" });
        const draft = path.join(temp, "repo");
        yield* git(draft, ["init", "--bare", "--template=", "--initial-branch=library"]);
        yield* fs
          .rename(draft, repository)
          .pipe(
            Effect.catch((error) =>
              stat(repository).pipe(
                Effect.flatMap((info) =>
                  info?.type === "Directory" ? Effect.void : Effect.fail(error),
                ),
              ),
            ),
          );
      }),
    );
  });

  const head = Effect.fn("HubDocuments.head")(function* () {
    const existing = yield* stat(repository);
    if (existing === null) return null;
    if (existing.type !== "Directory")
      return yield* new HubError({ message: "The project library repository is invalid." });
    const result = yield* git(repository, ["rev-parse", "--verify", "--quiet", ref], undefined, 1);
    return result.code === 0 ? result.output.trim() : null;
  });

  const versions = Effect.fn("HubDocuments.versions")(function* (
    commit: string,
    filename: string,
    limit?: number,
  ) {
    const result = yield* git(repository, [
      "log",
      "--format=%H",
      ...(limit === undefined ? [] : ["-n", String(limit)]),
      commit,
      "--",
      filename,
    ]);
    return result.output.trim().split("\n").filter(Boolean);
  });

  const readBlob = Effect.fn("HubDocuments.readBlob")(function* (
    version: string,
    filename: string,
  ) {
    return (yield* git(repository, ["show", `${version}:${filename}`])).output;
  });

  const commitDocument = Effect.fn("HubDocuments.commitDocument")(function* (
    parent: string | null,
    filename: string,
    text: string,
  ) {
    const blob = (yield* git(repository, ["hash-object", "-w", "--stdin"], text)).output.trim();
    const treeEntries =
      parent === null
        ? []
        : (yield* git(repository, ["ls-tree", "-z", parent])).output.split("\0").filter(Boolean);
    const entries = treeEntries.filter((entry) => !entry.endsWith(`\t${filename}`));
    entries.push(`100644 blob ${blob}\t${filename}`);
    const tree = (yield* git(
      repository,
      ["mktree", "-z"],
      entries.join("\0") + "\0",
    )).output.trim();
    return (yield* git(repository, [
      "commit-tree",
      tree,
      ...(parent === null ? [] : ["-p", parent]),
      "-m",
      `Update ${filename}`,
    ])).output.trim();
  });

  const commit = yield* head();
  if (change.action === "list") {
    const names =
      commit === null
        ? []
        : (yield* git(repository, ["ls-tree", "--name-only", "-z", commit])).output
            .split("\0")
            .filter((name) => name !== "" && name !== MEMORY_FILE);
    const documents: ReadonlyArray<HubDocument> = [
      { kind: "memory" },
      ...names.sort().map((name) => ({ kind: "library" as const, name: name.slice(0, -3) })),
    ];
    const entries = yield* Effect.forEach(documents, (document) =>
      (commit === null ? Effect.succeed([]) : versions(commit, fileOf(document), 1)).pipe(
        Effect.map(([version]) => ({ document, path: fileOf(document), version: version ?? null })),
      ),
    );
    return { entries } satisfies HubDocumentResult;
  }

  const { document } = change;
  const filename = fileOf(document);
  const entry = (version: string | null) => ({ document, path: filename, version });
  if (change.action === "history" || (change.action === "read" && change.version !== undefined)) {
    const history = commit === null ? [] : yield* versions(commit, filename);
    if (change.action === "history") return { entries: history.map(entry) };
    const version = change.version;
    if (version === undefined || !history.includes(version)) {
      return yield* new HubError({ message: "This version is unavailable." });
    }
    return { entries: [entry(version)], text: yield* readBlob(version, filename) };
  }

  const [version, previous] = commit === null ? [] : yield* versions(commit, filename, 2);
  const text = version === undefined ? "" : yield* readBlob(version, filename);
  const current = { entries: [entry(version ?? null)], text };
  if (change.action === "read") return current;

  // Repeating the write that produced the current version succeeds, so a lost reply can be retried.
  const unchanged = version !== undefined && text === change.text;
  if (unchanged && [version, previous ?? null].includes(change.expectedVersion)) return current;
  if (change.expectedVersion !== (version ?? null)) {
    return yield* new HubError({
      message: "The document changed. Read its latest version before saving.",
    });
  }

  yield* ensureRepository();
  const next = yield* commitDocument(commit, filename, change.text);
  // The ref is the only published state. A crash before this point leaves unreachable objects.
  const updated = yield* git(repository, ["update-ref", ref, next, commit ?? ""], undefined, 128);
  if (updated.code !== 0) {
    return yield* new HubError({
      message: "The library changed. Read its latest version before saving.",
    });
  }
  return { entries: [entry(next)], text: change.text };
});
