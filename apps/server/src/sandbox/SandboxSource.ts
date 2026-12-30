// oxlint-disable effecttsgo/node-builtin-import -- Git streams file contents, which only Node's incremental hash digests without holding them.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

/** Paths an error names before it says how many more there are. */
const NAMED_PATHS = 20;
const GIT_TIMEOUT_MS = 5 * 60_000;
/** Enough of a file's end to find a key that two chunks split. */
const SECRET_OVERLAP = 256;
const LFS_HEADER = "version https://git-lfs.github.com/spec/";

const PRIVATE_NAME =
  /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|\.netrc|\.git-credentials|id_(rsa|dsa|ed25519|ecdsa)(?!\.pub$)[^/]*|[^/]+\.(p12|pfx|p8|mobileprovision|jks|keystore))$/i;
const SECRET =
  /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60}|sk-ant-[A-Za-z0-9_-]{24}|sk-(?:proj-)?[A-Za-z0-9]{40}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{20}|glpat-[A-Za-z0-9_-]{20}|npm_[A-Za-z0-9]{36}|lin_api_[A-Za-z0-9]{30}|AIza[0-9A-Za-z_-]{35}|_authToken=[^$\s]|-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40}/;

export type SandboxSourceRefusal =
  | "not-a-repository"
  | "snapshot"
  | "untracked"
  | "secret"
  | "ignored"
  | "unsupported"
  | "git";

/** The checkout cannot be sent as it is. The message names the files, never their contents. */
export class SandboxSourceError extends Schema.TaggedError<SandboxSourceError>()(
  "SandboxSourceError",
  {
    reason: Schema.Literals([
      "not-a-repository",
      "snapshot",
      "untracked",
      "secret",
      "ignored",
      "unsupported",
      "git",
    ]),
    message: Schema.String,
    paths: Schema.optional(Schema.Array(Schema.String)),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface SandboxSourceFile {
  readonly path: string;
  readonly mode: "100644" | "100755" | "120000";
  readonly size: number;
  readonly sha256: string;
  /** The Git object that holds this content here. */
  readonly oid: string;
  /** Sent as Git's own compressed object file, for the job's `.git` folder. */
  readonly loose?: boolean | undefined;
}

export interface FrozenSource {
  readonly topLevel: string;
  readonly baseCommit: string;
  /** The newest commit of this branch a remote also has, for checks that compare with it. */
  readonly pushedCommit: string | null;
  /** Whether the files differ from `baseCommit`. */
  readonly edited: boolean;
  /** Sorted by path, in UTF-8 byte order. With history, a small `.git` folder is among them. */
  readonly files: ReadonlyArray<SandboxSourceFile>;
  /** The checkout's own files, without `.git`. */
  readonly fileCount: number;
  readonly newFiles: ReadonlyArray<string>;
  /** Files in Git that were asked to be left out, and folders of them, which end in `/`. */
  readonly leftOut: ReadonlyArray<string>;
  /** The same for files that are not in Git. */
  readonly leftOutNew: ReadonlyArray<string>;
}

/**
 * The exact files a sandbox gets. The freeze is a Git tree, so edits made after it reach neither
 * the digest nor the upload.
 */
export class SandboxSource extends Context.Service<
  SandboxSource,
  {
    /** Refuses secrets, ignored files and any untracked file neither list explains. */
    readonly freeze: (input: {
      readonly cwd: string;
      readonly id: string;
      /** Untracked files or folders to send. */
      readonly include: ReadonlyArray<string>;
      /** Files or folders to leave out, tracked or not. The result names them. */
      readonly leaveOut: ReadonlyArray<string>;
      /** Send the commits since the last pushed one too, for commands that compare with it. */
      readonly history?: boolean | undefined;
      /** Contents, by SHA-256, that only look like a secret. CCloud's project settings list them. */
      readonly allow?: ReadonlySet<string> | undefined;
    }) => Effect.Effect<FrozenSource, SandboxSourceError>;
    /** The bytes of frozen files, each checked against its hash. All are in memory at once. */
    readonly read: (
      topLevel: string,
      files: ReadonlyArray<Pick<SandboxSourceFile, "oid" | "sha256" | "size" | "loose">>,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly sha256: string; readonly bytes: Uint8Array }>,
      SandboxSourceError
    >;
  }
>()("t3/sandbox/SandboxSource") {}

const named = (paths: ReadonlyArray<string>) =>
  paths.length <= NAMED_PATHS
    ? paths.join(", ")
    : `${paths.slice(0, NAMED_PATHS).join(", ")} and ${paths.length - NAMED_PATHS} more`;

const refuse = (reason: SandboxSourceRefusal, message: string, paths?: ReadonlyArray<string>) =>
  new SandboxSourceError({
    reason,
    message,
    ...(paths === undefined ? {} : { paths: paths.slice(0, NAMED_PATHS) }),
  });

const byBytes = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));

const normalized = (path: string) => path.replace(/^\.\//, "").replace(/\/+$/, "");

/** `a` covers `a` itself and everything below it. */
const covers = (entries: ReadonlyArray<string>, path: string) =>
  entries.some((entry) => path === entry || path.startsWith(`${entry}/`));

export const holdsSecret = (text: string) => SECRET.test(text);
export const hasPrivateName = (path: string) => PRIVATE_NAME.test(path);

/** A link may only point inside the checkout: elsewhere it names something the sandbox lacks. */
const linkEscapes = (path: string, target: string) => {
  if (target.startsWith("/") || target.includes("\\")) return true;
  const resolved = NodePath.posix.normalize(
    NodePath.posix.join(NodePath.posix.dirname(path), target),
  );
  return resolved === ".." || resolved.startsWith("../");
};

interface ContentFacts {
  readonly sha256: string;
  readonly size: number;
}

interface BlobFacts extends ContentFacts {
  /** The same object as the file Git would keep it in. */
  readonly loose: ContentFacts | undefined;
  readonly secret: boolean;
  readonly lfs: boolean;
  /** Kept for links only. */
  readonly text: string;
}

interface GitObject {
  readonly type: string;
  readonly bytes: Uint8Array;
}

/** Git's format for one object in a file of its own. */
const looseObject = ({ type, bytes }: GitObject) =>
  NodeZlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`), bytes]), {
    level: 1,
  });

const factsOf = (bytes: Uint8Array): ContentFacts => ({
  sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
  size: bytes.length,
});

/** Reads `git cat-file --batch` output, whose records are a header line, the bytes and a newline. */
export function readBatch(
  onBlob: (oid: string, facts: BlobFacts, object: GitObject) => void,
  options: {
    /** Objects whose bytes the caller wants whole. */
    readonly whole?: ReadonlySet<string>;
    readonly scan: ReadonlySet<string>;
    readonly keep: ReadonlySet<string>;
    readonly loose: ReadonlySet<string>;
  },
) {
  let header = "";
  let current:
    | {
        readonly oid: string;
        readonly type: string;
        readonly size: number;
        readonly hash: NodeCrypto.Hash;
        readonly chunks: Uint8Array[];
        left: number;
        tail: string;
        head: string;
        text: string;
        secret: boolean;
      }
    | undefined;
  let separator = false;
  return (chunk: Uint8Array) => {
    let at = 0;
    while (at < chunk.length) {
      if (separator) {
        separator = false;
        at += 1;
        continue;
      }
      if (current === undefined) {
        const end = chunk.indexOf(10, at);
        const stop = end === -1 ? chunk.length : end;
        header += Buffer.from(chunk.subarray(at, stop)).toString("latin1");
        at = stop + 1;
        if (end === -1) return;
        const [oid = "", type = "", size] = header.split(" ");
        header = "";
        // A missing object prints "<oid> missing" and no bytes; the caller sees it was not read.
        if (size === undefined) continue;
        current = {
          oid,
          type,
          chunks: [],
          size: Number(size),
          left: Number(size),
          hash: NodeCrypto.createHash("sha256"),
          tail: "",
          head: "",
          text: "",
          secret: false,
        };
      }
      const taken = chunk.subarray(at, at + current.left);
      at += taken.length;
      current.left -= taken.length;
      current.hash.update(taken);
      if (current.head.length < LFS_HEADER.length) {
        current.head += Buffer.from(taken.subarray(0, LFS_HEADER.length)).toString("latin1");
      }
      if (options.loose.has(current.oid) || options.whole?.has(current.oid) === true) {
        current.chunks.push(Buffer.from(taken));
      }
      if (options.keep.has(current.oid)) current.text += Buffer.from(taken).toString("utf8");
      if (!current.secret && options.scan.has(current.oid)) {
        const text = current.tail + Buffer.from(taken).toString("latin1");
        current.secret = SECRET.test(text);
        current.tail = text.slice(-SECRET_OVERLAP);
      }
      if (current.left > 0) return;
      const object = { type: current.type, bytes: Buffer.concat(current.chunks) };
      const facts: BlobFacts = {
        sha256: current.hash.digest("hex"),
        size: current.size,
        secret: current.secret,
        lfs: current.head.startsWith(LFS_HEADER),
        text: current.text,
        loose: options.loose.has(current.oid) ? factsOf(looseObject(object)) : undefined,
      };
      onBlob(current.oid, facts, object);
      current = undefined;
      separator = true;
    }
  };
}

const make = Effect.gen(function* () {
  const handoffs = yield* HandoffGit.HandoffGit;
  const processes = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;

  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Partial<VcsProcess.VcsProcessInput> = {},
  ) =>
    processes
      .run({
        operation: "SandboxSource",
        command: "git",
        cwd,
        args,
        timeoutMs: GIT_TIMEOUT_MS,
        ...options,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SandboxSourceError({
              reason: "git",
              message: "Git could not read this checkout, so nothing was sent.",
              cause,
            }),
        ),
      );

  /** Whole NUL-ended records, however much there is; the buffered output is capped. */
  const records = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
    const decoder = new TextDecoder("utf-8");
    const found: string[] = [];
    let partial = "";
    yield* git(cwd, args, {
      onStdoutChunk: (chunk) => {
        const parts = (partial + decoder.decode(chunk, { stream: true })).split("\0");
        partial = parts.pop() ?? "";
        for (const part of parts) if (part !== "") found.push(part);
      },
    });
    return found;
  });

  const readTree = (cwd: string, tree: string) =>
    records(cwd, ["ls-tree", "-r", "-z", "--full-tree", tree]).pipe(
      Effect.map((entries) =>
        entries.map((entry) => {
          const tab = entry.indexOf("\t");
          const [mode = "", , oid = ""] = entry.slice(0, tab).split(" ");
          return { mode, oid, path: entry.slice(tab + 1) };
        }),
      ),
    );

  const pushedCommitOf = Effect.fnUntraced(function* (topLevel: string, tip: string) {
    const refs = yield* git(topLevel, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
    ]);
    const ref = refs.stdout.split("\n").find((name) => name !== "");
    if (ref === undefined) return null;
    const base = yield* git(topLevel, ["merge-base", tip, ref], { allowNonZeroExit: true });
    return base.exitCode === 0 ? base.stdout.trim() : null;
  });

  /**
   * The files of a `.git` folder that holds the last pushed commit and everything since, and
   * nothing else of this repository: no hooks, configuration or other branches.
   */
  const historyFiles = Effect.fn("SandboxSource.historyFiles")(function* (input: {
    readonly id: string;
    readonly topLevel: string;
    readonly tip: string;
    readonly base: string;
    readonly leaveOut: ReadonlyArray<string>;
  }) {
    const { topLevel, tip, base, leaveOut } = input;
    const out = (args: ReadonlyArray<string>, options?: Partial<VcsProcess.VcsProcessInput>) =>
      git(topLevel, args, options).pipe(Effect.map((result) => result.stdout.trim()));
    const store = (text: string) => out(["hash-object", "-w", "--stdin"], { stdin: text });

    const objects = new Set<string>([base, yield* out(["rev-parse", `${base}^{tree}`])]);
    // The tip too: `rev-list` names a content once, maybe at a path that is left out.
    for (const commit of [base, tip]) {
      const args = ["ls-tree", "-r", "-t", "-z", "--full-tree", commit];
      for (const entry of yield* records(topLevel, args)) {
        const tab = entry.indexOf("\t");
        const [, type, oid = ""] = entry.slice(0, tab).split(" ");
        // Trees still name what was left out; only its content stays here.
        if (type === "tree" || (type === "blob" && !covers(leaveOut, entry.slice(tab + 1)))) {
          objects.add(oid);
        }
      }
    }
    const since: string[] = [];
    let partial = "";
    const decoder = new TextDecoder("utf-8");
    yield* git(topLevel, ["rev-list", "--objects", tip, "--not", base], {
      onStdoutChunk: (chunk) => {
        const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
        partial = lines.pop() ?? "";
        since.push(...lines);
      },
    });
    for (const line of since) {
      const space = line.indexOf(" ");
      const oid = space === -1 ? line : line.slice(0, space);
      if (oid !== "" && (space === -1 || !covers(leaveOut, line.slice(space + 1))))
        objects.add(oid);
    }
    const parents = yield* out(["rev-list", "--parents", tip, "--not", base], {
      maxOutputBytes: 10_000_000,
    });
    const shallow = [base];
    for (const line of parents.split("\n")) {
      const [commit = "", ...above] = line.split(" ");
      if (above.some((parent) => !objects.has(parent))) shallow.push(commit);
    }

    const gitDir = (yield* git(topLevel, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
    ])).stdout.replace(/\r?\n$/, "");
    const indexPath = NodePath.join(gitDir, `t3-sandbox-index-${input.id}`);
    const index = yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: indexPath };
      yield* git(topLevel, ["-c", "core.hooksPath=/dev/null", "read-tree", tip], { env });
      const absent = (yield* records(topLevel, [
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "--full-tree",
        tip,
      ])).filter((path) => covers(leaveOut, path));
      if (absent.length > 0) {
        // Otherwise the job's Git reports every file left out as deleted.
        yield* git(topLevel, ["update-index", "--skip-worktree", "-z", "--stdin"], {
          env,
          stdin: absent.map((path) => `${path}\0`).join(""),
        });
      }
      return yield* out(["hash-object", "-w", "--no-filters", "--", indexPath]);
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );

    const plain: ReadonlyArray<readonly [string, string]> = [
      [".git/HEAD", yield* store(`${tip}\n`)],
      [
        ".git/config",
        // The real address can carry a credential, and nothing in the job may fetch from it.
        yield* store(
          '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote "origin"]\n\turl = /not-available\n',
        ),
      ],
      [".git/index", index],
      [".git/shallow", yield* store(`${shallow.toSorted().join("\n")}\n`)],
      [".git/refs/remotes/origin/HEAD", yield* store("ref: refs/remotes/origin/main\n")],
      [".git/refs/remotes/origin/main", yield* store(`${base}\n`)],
    ];
    return [
      ...plain.map(([path, oid]) => ({ path, mode: "100644", oid, loose: false })),
      ...[...objects].map((oid) => ({
        path: `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`,
        mode: "100644",
        oid,
        loose: true,
      })),
    ];
  });

  const freeze: SandboxSource["Service"]["freeze"] = Effect.fn("SandboxSource.freeze")(
    function* (input) {
      const top = yield* git(input.cwd, ["rev-parse", "--show-toplevel"], {
        allowNonZeroExit: true,
      });
      if (top.exitCode !== 0) {
        return yield* refuse(
          "not-a-repository",
          "This chat's folder is not a Git checkout, so there is no exact source to send.",
        );
      }
      // Read before the freeze, so a file staged in between is still reported as untracked.
      const tracked = new Set(
        yield* records(top.stdout.replace(/\r?\n$/, ""), [
          "ls-files",
          "--cached",
          "-z",
          "--full-name",
        ]),
      );
      const { topLevel, tip, tipTree, tree } = yield* handoffs
        .snapshot({ cwd: input.cwd, id: input.id })
        .pipe(
          Effect.mapError(
            (cause) =>
              new SandboxSourceError({
                reason: "snapshot",
                message: `The checkout could not be frozen, so nothing was sent. ${cause.message}`,
                cause,
              }),
          ),
        );
      const include = input.include.map(normalized);
      const leaveOut = input.leaveOut.map(normalized);
      const base = new Map((yield* readTree(topLevel, tipTree)).map((file) => [file.path, file]));
      const frozen = yield* readTree(topLevel, tree);

      const leftOut = new Set<string>();
      const leftOutNew = new Set<string>();
      const newFiles: string[] = [];
      const unexplained: string[] = [];
      const files = frozen.filter(({ path }) => {
        // Leaving out wins, so naming a folder and one file in it to skip works.
        const skipped = leaveOut.find((entry) => covers([entry], path));
        if (skipped !== undefined) {
          (tracked.has(path) ? leftOut : leftOutNew).add(
            skipped === path ? skipped : `${skipped}/`,
          );
          return false;
        }
        if (tracked.has(path)) return true;
        (covers(include, path) ? newFiles : unexplained).push(path);
        return true;
      });
      if (unexplained.length > 0) {
        return yield* refuse(
          "untracked",
          `These files are not in Git yet: ${named(unexplained)}. Name each one, or its folder, to include or to leave out, then submit again. Nothing was sent.`,
          unexplained,
        );
      }

      const missing = include.filter((entry) => !files.some(({ path }) => covers([entry], path)));
      if (missing.length > 0) {
        return yield* refuse(
          "ignored",
          `Nothing to include at ${named(missing)}: Git ignores it, or it does not exist. Ignored files are never sent. Nothing was sent.`,
          missing,
        );
      }

      const unreadable = files.filter(({ path }) => path.includes("\uFFFD"));
      const submodules = files.filter(({ mode }) => mode === "160000");
      if (unreadable.length > 0 || submodules.length > 0) {
        const paths = [...unreadable, ...submodules].map(({ path }) => path);
        return yield* refuse(
          "unsupported",
          `A sandbox cannot receive submodules or file names that are not UTF-8 yet: ${named(paths)}. Nothing was sent.`,
          paths,
        );
      }

      const added = files.filter(({ path }) => !base.has(path));
      if (added.length > 0) {
        const ignored = yield* git(topLevel, ["check-ignore", "--no-index", "-z", "--stdin"], {
          stdin: added.map(({ path }) => `${path}\0`).join(""),
          allowNonZeroExit: true,
          maxOutputBytes: 10_000_000,
        });
        const paths = ignored.stdout.split("\0").filter((path) => path !== "");
        if (ignored.exitCode > 1 || paths.length > 0) {
          return yield* refuse(
            "ignored",
            `Git ignores these files, so they are not sent: ${named(paths)}. Unstage them, then submit again. Nothing was sent.`,
            paths,
          );
        }
      }

      const pushedCommit = yield* pushedCommitOf(topLevel, tip);
      const published = new Set(
        pushedCommit === null
          ? []
          : (yield* readTree(topLevel, pushedCommit)).map(({ oid }) => oid),
      );
      // What a remote already has was shared before; only this machine's own work can leak here.
      const privateNames = files
        .filter(({ path, oid }) => !published.has(oid) && hasPrivateName(path))
        .map(({ path }) => path);
      if (privateNames.length > 0) {
        return yield* refuse(
          "secret",
          `These files usually hold credentials, so nothing was sent: ${named(privateNames)}.`,
          privateNames,
        );
      }

      if (input.history === true && (pushedCommit === null || tip.length !== 40)) {
        return yield* refuse(
          "unsupported",
          "This job needs Git history, but the branch has no commit in common with origin's main branch, or uses SHA-256 object names. Nothing was sent.",
        );
      }
      const sent = [
        ...files.map((file) => ({ ...file, loose: false })),
        ...(input.history === true && pushedCommit !== null
          ? yield* historyFiles({ id: input.id, topLevel, tip, base: pushedCommit, leaveOut })
          : []),
      ];
      const oids = new Set(sent.map(({ oid }) => oid));
      const facts = new Map<string, BlobFacts>();
      yield* git(topLevel, ["cat-file", "--batch"], {
        stdin: [...oids].map((oid) => `${oid}\n`).join(""),
        onStdoutChunk: readBatch((oid, fact) => facts.set(oid, fact), {
          scan: new Set([...oids].filter((oid) => !published.has(oid))),
          keep: new Set(files.filter(({ mode }) => mode === "120000").map(({ oid }) => oid)),
          loose: new Set(sent.filter(({ loose }) => loose).map(({ oid }) => oid)),
        }),
      });
      if (facts.size !== oids.size) {
        return yield* refuse(
          "git",
          "Git returned only part of this checkout, so nothing was sent.",
        );
      }

      const where = (test: (fact: BlobFacts, file: (typeof files)[number]) => boolean) =>
        files.filter((file) => test(facts.get(file.oid)!, file)).map(({ path }) => path);
      const isSecret = (fact: BlobFacts) => fact.secret && input.allow?.has(fact.sha256) !== true;
      const secrets = where(isSecret);
      if (secrets.length === 0 && sent.some(({ oid }) => isSecret(facts.get(oid)!))) {
        return yield* refuse(
          "secret",
          "A commit that is not pushed yet seems to contain a key or token, so nothing was sent. The files no longer show it, but the commit does.",
        );
      }
      if (secrets.length > 0) {
        return yield* refuse(
          "secret",
          `These files seem to contain a key or token, so nothing was sent: ${named(secrets)}.`,
          secrets,
        );
      }
      const lfs = where((fact) => fact.lfs);
      if (lfs.length > 0) {
        return yield* refuse(
          "unsupported",
          `A sandbox cannot receive Git LFS files yet: ${named(lfs)}. Nothing was sent.`,
          lfs,
        );
      }
      const escaping = where(
        (fact, { mode, path }) => mode === "120000" && linkEscapes(path, fact.text),
      );
      if (escaping.length > 0) {
        return yield* refuse(
          "unsupported",
          `These links point outside the checkout: ${named(escaping)}. Nothing was sent.`,
          escaping,
        );
      }

      return {
        topLevel,
        baseCommit: tip,
        pushedCommit,
        edited:
          files.length !== base.size ||
          files.some(({ path, mode, oid }) => {
            const before = base.get(path);
            return before?.oid !== oid || before.mode !== mode;
          }),
        files: sent
          .map(({ path, mode, oid, loose }) => {
            const fact = facts.get(oid)!;
            const { sha256, size } = loose ? fact.loose! : fact;
            return {
              path,
              mode: mode as SandboxSourceFile["mode"],
              size,
              sha256,
              oid,
              ...(loose ? { loose } : {}),
            };
          })
          .toSorted((left, right) => byBytes(left.path, right.path)),
        fileCount: files.length,
        newFiles: newFiles.toSorted(byBytes),
        leftOut: [...leftOut].toSorted(byBytes),
        leftOutNew: [...leftOutNew].toSorted(byBytes),
      };
    },
  );

  const read: SandboxSource["Service"]["read"] = Effect.fn("SandboxSource.read")(
    function* (topLevel, files) {
      const wanted = new Set(files.map(({ oid }) => oid));
      const objects = new Map<string, GitObject>();
      yield* git(topLevel, ["cat-file", "--batch"], {
        stdin: [...wanted].map((oid) => `${oid}\n`).join(""),
        onStdoutChunk: readBatch((oid, _facts, object) => objects.set(oid, object), {
          whole: wanted,
          scan: new Set(),
          keep: new Set(),
          loose: new Set(),
        }),
      });
      return yield* Effect.forEach(files, (file) => {
        const object = objects.get(file.oid);
        const bytes =
          object === undefined || file.loose !== true ? object?.bytes : looseObject(object);
        if (bytes === undefined || factsOf(bytes).sha256 !== file.sha256) {
          return refuse("git", "A frozen file no longer matches its hash, so it was not sent.");
        }
        return Effect.succeed({ sha256: file.sha256, bytes });
      });
    },
  );

  return SandboxSource.of({ freeze, read });
});

export const layer = Layer.effect(SandboxSource, make);
