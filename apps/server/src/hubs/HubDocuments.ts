import { HubError, type HubDocumentAction, type HubDocumentResult } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const MAX_DOCUMENT_LENGTH = 16_384;

const digest = (text: string) =>
  Effect.promise(async () => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Buffer.from(bytes).toString("hex");
  });

export const access = Effect.fn("HubDocuments.access")(function* (
  stateDir: string,
  workspace: string,
  libraryName: string,
  change: HubDocumentAction,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = [".t3-hubs", libraryName];
  const memory = { kind: "memory" } as const;
  const library = [...base, "Library"];
  const workspaceRoot = yield* fs.realPath(workspace);
  const libraryId = yield* digest(`${workspaceRoot}\0${libraryName}`);
  const stat = (file: string) =>
    fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const directory = Effect.fn("HubDocuments.directory")(function* (
    components: ReadonlyArray<string>,
    create: boolean,
  ) {
    let current = workspaceRoot;
    for (const component of components) {
      current = path.join(current, component);
      const info = yield* stat(current);
      if (info === null && create) yield* fs.makeDirectory(current);
      else if (info === null) return null;
      else if (info.type !== "Directory") {
        return yield* new HubError({
          message: "A Hub document directory must be a regular directory.",
        });
      }
    }
    return current;
  });

  const read = Effect.fn("HubDocuments.read")(function* (
    document: typeof memory | { readonly kind: "library"; readonly name: string },
    create = false,
  ) {
    const components = document.kind === "memory" ? base : library;
    const filename = document.kind === "memory" ? "MEMORY.md" : `${document.name}.md`;
    const relative = [...components, filename].join("/");
    const parent = yield* directory(components, create);
    const filenamePath = parent === null ? null : path.join(parent, filename);
    const info = filenamePath === null ? null : yield* stat(filenamePath);
    if (info === null || filenamePath === null) {
      return { entry: { document, path: relative, version: null }, text: "", parent, filenamePath };
    }
    if (info.type !== "File" || info.size > BigInt(MAX_DOCUMENT_LENGTH * 4)) {
      return yield* new HubError({
        message: "Hub documents must be regular Markdown files within the size limit.",
      });
    }
    const text = yield* fs.readFileString(filenamePath);
    if (text.length > MAX_DOCUMENT_LENGTH) {
      return yield* new HubError({ message: "The Hub document exceeds the size limit." });
    }
    const version = yield* digest(text);
    return { entry: { document, path: relative, version }, text, parent, filenamePath };
  });

  const repository = path.join(stateDir, "hub-libraries", libraryId);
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
              "user.name=T3 Code Hub",
              "-c",
              "user.email=hub@t3.codes",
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
      yield* Effect.logWarning("Hub Library Git command failed", {
        code: result.code,
        stderr: result.stderr,
      });
      return yield* new HubError({ message: "Could not update the Hub Library repository." });
    }
    return result;
  });

  const ensureRepository = Effect.fn("HubDocuments.ensureRepository")(function* () {
    const existing = yield* stat(repository);
    if (existing?.type === "Directory") return;
    if (existing !== null)
      return yield* new HubError({ message: "The Hub Library repository is invalid." });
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
      return yield* new HubError({ message: "The Hub Library repository is invalid." });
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

  const currentLibrary = Effect.fn("HubDocuments.currentLibrary")(function* (
    document: { readonly kind: "library"; readonly name: string },
    filename: string,
    commit: string | null,
    includeText = true,
  ) {
    const [version] = commit === null ? [] : yield* versions(commit, filename, 1);
    if (version === undefined) return { ...(yield* read(document)), committed: false };
    return {
      entry: { document, path: `Library/${filename}`, version },
      text: includeText ? yield* readBlob(version, filename) : "",
      committed: true,
    };
  });

  const commit =
    change.action !== "list" && change.document.kind === "memory" ? null : yield* head();
  if (change.action === "list") {
    const root = yield* directory(library, false);
    const names = new Set(root === null ? [] : yield* fs.readDirectory(root));
    if (commit !== null) {
      for (const name of (yield* git(repository, [
        "ls-tree",
        "--name-only",
        "-z",
        commit,
      ])).output.split("\0")) {
        names.add(name);
      }
    }
    const entries = [(yield* read(memory)).entry];
    for (const filename of [...names].sort()) {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}\.md$/.test(filename)) continue;
      const document = { kind: "library", name: filename.slice(0, -3) } as const;
      entries.push((yield* currentLibrary(document, filename, commit, false)).entry);
    }
    return { entries } satisfies HubDocumentResult;
  }

  if (change.document.kind === "library") {
    const document = change.document;
    const filename = `${document.name}.md`;
    const relative = `Library/${filename}`;
    const entry = (version: string | null) => ({ document, path: relative, version });
    if (change.action === "history" || (change.action === "read" && change.version !== undefined)) {
      const history = commit === null ? [] : yield* versions(commit, filename);
      if (change.action === "history") return { entries: history.map(entry) };
      const version = change.version;
      if (version === undefined || !history.includes(version)) {
        return yield* new HubError({ message: "This Hub Library version is unavailable." });
      }
      return { entries: [entry(version)], text: yield* readBlob(version, filename) };
    }

    const current = yield* currentLibrary(document, filename, commit);
    if (change.action === "read") return { entries: [current.entry], text: current.text };

    const tracked = current.committed;
    if (change.expectedVersion !== current.entry.version) {
      if (commit !== null && tracked && change.text === current.text) {
        const [, previous] = yield* versions(commit, filename, 2);
        if (
          (previous ?? null) === change.expectedVersion ||
          (previous !== undefined &&
            change.expectedVersion === (yield* digest(yield* readBlob(previous, filename))))
        ) {
          return { entries: [current.entry], text: current.text };
        }
      }
      return yield* new HubError({
        message: "The Hub document changed. Read its latest version before saving.",
      });
    }
    if (tracked && current.text === change.text)
      return { entries: [current.entry], text: current.text };

    yield* ensureRepository();
    const parent =
      tracked || current.entry.version === null
        ? commit
        : yield* commitDocument(commit, filename, current.text);
    const next =
      parent !== commit && current.text === change.text && parent !== null
        ? parent
        : yield* commitDocument(parent, filename, change.text);
    // The ref is the only published state. A crash before this point leaves unreachable objects.
    const updated = yield* git(repository, ["update-ref", ref, next, commit ?? ""], undefined, 128);
    if (updated.code !== 0) {
      return yield* new HubError({
        message: "The Hub Library changed. Read its latest version before saving.",
      });
    }
    return { entries: [entry(next)], text: change.text };
  }

  if (change.action === "history" || (change.action === "read" && change.version !== undefined)) {
    return yield* new HubError({ message: "Version history is available for Library notes." });
  }

  const { entry, text, parent, filenamePath } = yield* read(
    change.document,
    change.action === "write",
  );
  if (change.action === "read") return { entries: [entry], text };
  if (change.expectedVersion !== entry.version) {
    return yield* new HubError({
      message: "The Hub document changed. Read its latest version before saving.",
    });
  }
  if (parent === null || filenamePath === null) {
    return yield* new HubError({ message: "The Hub document directory was unavailable." });
  }
  yield* Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".hub-" });
      const draft = path.join(temp, "document.md");
      yield* fs.writeFileString(draft, change.text);
      yield* fs.rename(draft, filenamePath);
    }),
  );
  const result = yield* read(change.document);
  return { entries: [result.entry], text: result.text };
});
