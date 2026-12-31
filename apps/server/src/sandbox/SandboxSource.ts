// oxlint-disable effecttsgo/node-builtin-import -- Git streams file contents, which only Node's incremental hash digests without holding them.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

/** Paths an error names before it says how many more there are. */
const NAMED_PATHS = 20;
const GIT_TIMEOUT_MS = 5 * 60_000;
/** Enough of a file's end to find a key that two chunks split. */
const SECRET_OVERLAP = 512;
// CCloud accepts only exactly this. The real address can carry a credential, and nothing in the
// job may fetch from it.
const HISTORY_CONFIG = `[core]
\trepositoryformatversion = 0
\tfilemode = true
\tbare = false
[gc]
\tauto = 0
[remote "origin"]
\turl = /not-available
\tfetch = +refs/heads/*:refs/remotes/origin/*
`;
const MAX_FILES = 60_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Set by CCloud's contract: equal files make equal commits, and no person is named in them. */
const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: "sandbox",
  GIT_AUTHOR_EMAIL: "sandbox@invalid",
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_NAME: "sandbox",
  GIT_COMMITTER_EMAIL: "sandbox@invalid",
  GIT_COMMITTER_DATE: "@0 +0000",
};
const LFS_HEADER = "version https://git-lfs.github.com/spec/";

const PRIVATE_NAME =
  /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|\.netrc|\.git-credentials|id_(rsa|dsa|ed25519|ecdsa)(?!\.pub$)[^/]*|[^/]+\.(p12|pfx|p8|pem|key|mobileprovision|jks|keystore))$/i;
// A key's line breaks can be the two characters `\\n`, as in a service account's JSON file.
// A repeated header must end at its line break, or a crafted file takes exponential time to scan.
const SECRET =
  /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60}|sk-ant-[A-Za-z0-9_-]{24}|sk-(?:proj-)?[A-Za-z0-9]{40}|sk_live_[A-Za-z0-9]{20}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{20}|glpat-[A-Za-z0-9_-]{20}|npm_[A-Za-z0-9]{36}|lin_api_[A-Za-z0-9]{30}|AIza[0-9A-Za-z_-]{35}|_auth(?:Token)=[^$\s]|-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[nr]|(?:Proc-Type|DEK-Info|Version|Comment):[^\\\r\n]{1,100}(?:\\[nr]|[\r\n]))*(?:\s|\\[nr]|(?:Proc-Type|DEK-Info|Version|Comment):[^\\\r\n]{1,100})[A-Za-z0-9+/=]{40}/;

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
  /** The project folder below `topLevel`, or `.`. The command runs there. */
  readonly dir: string;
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
    /**
     * Refuses secrets, ignored files and any untracked file neither list explains. Paths given
     * and named in errors are relative to `cwd`; those in the result, to the checkout.
     */
    readonly freeze: (input: {
      readonly cwd: string;
      readonly id: string;
      /** Untracked files or folders to send. */
      readonly include: ReadonlyArray<string>;
      /** Files or folders to leave out, tracked or not. The result names them. */
      readonly leaveOut: ReadonlyArray<string>;
      /**
       * Also send the state this branch left main at, for commands that compare with it. The
       * branch's own commits stay here: they can hold what the files no longer do.
       */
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

/** `a` covers `a` itself and everything below it. */
const covers = (entry: string, path: string) =>
  entry === "." || path === entry || path.startsWith(`${entry}/`);

export const holdsSecret = (text: string) => SECRET.test(text);
const hasPrivateName = (path: string) => PRIVATE_NAME.test(path);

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

interface TreeFile {
  readonly mode: string;
  readonly oid: string;
  readonly path: string;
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
function readBatch(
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

  /**
   * Tracked files and folders Git cannot look at. Its `add` leaves these as they were, or out, and
   * still succeeds, so the freeze would not be what is on disk. Only its warnings tell.
   */
  const unreadable = Effect.fnUntraced(function* (topLevel: string, tracked: ReadonlySet<string>) {
    const { stderr, stderrTruncated } = yield* git(
      topLevel,
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=all",
      ],
      { onStdoutChunk: () => {} },
    );
    if (stderrTruncated) {
      return yield* refuse("git", "Git could not read much of this checkout. Nothing was sent.");
    }
    return stderr.split(/\r?\n/).flatMap((line) => {
      const folder = /could not open directory '(.+)'/.exec(line)?.[1];
      if (folder !== undefined) return [folder.replace(/\/+$/, "")];
      const file = line.slice(0, line.lastIndexOf(": "));
      return tracked.has(file) ? [file] : [];
    });
  });

  const remoteBaseOf = Effect.fnUntraced(function* (topLevel: string, tip: string) {
    const refs = yield* git(topLevel, [
      "for-each-ref",
      "--format=%(refname) %(symref)",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
    ]);
    const ref = refs.stdout
      .split("\n")
      .map((line) => line.trim().split(" ").at(-1) ?? "")
      .find((name) => name !== "" && name !== "refs/remotes/origin/HEAD");
    if (ref === undefined) return null;
    const base = yield* git(topLevel, ["merge-base", tip, ref], { allowNonZeroExit: true });
    return base.exitCode === 0 ? { ref, commit: base.stdout.trim() } : null;
  });

  /**
   * The files of a `.git` folder with two commits made here: the files this branch left main
   * with, and the ones that are sent. No real commit goes along, so no name, message or content
   * that only the history holds, and no hooks, configuration or other branches.
   */
  const historyFiles = Effect.fn("SandboxSource.historyFiles")(function* (input: {
    readonly id: string;
    readonly topLevel: string;
    readonly base: { readonly ref: string; readonly commit: string };
    readonly snapshot: ReadonlyArray<TreeFile>;
    readonly isLeftOut: (path: string) => boolean;
  }) {
    const { topLevel, base, snapshot, isLeftOut } = input;
    const out = (args: ReadonlyArray<string>, options?: Partial<VcsProcess.VcsProcessInput>) =>
      git(topLevel, args, options).pipe(Effect.map((result) => result.stdout.trim()));
    const store = (text: string) => out(["hash-object", "-w", "--stdin"], { stdin: text });

    const gitDir = (yield* git(topLevel, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
    ])).stdout.replace(/\r?\n$/, "");
    const indexPath = NodePath.join(gitDir, `t3-sandbox-index-${input.id}`);
    // The user's settings must not put parts of this index in other files or start a daemon.
    const plainIndex = [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.splitIndex=false",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
    ];
    const { index, tree } = yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: indexPath };
      yield* git(topLevel, [...plainIndex, "update-index", "-z", "--index-info"], {
        env,
        stdin: snapshot.map(({ mode, oid, path }) => `${mode} ${oid}\t${path}\0`).join(""),
      });
      const written = yield* out([...plainIndex, "write-tree"], { env });
      const absent = snapshot.filter(({ path }) => isLeftOut(path));
      if (absent.length > 0) {
        // Otherwise the job's Git reports every file left out as deleted.
        yield* git(topLevel, [...plainIndex, "update-index", "--skip-worktree", "-z", "--stdin"], {
          env,
          stdin: absent.map(({ path }) => `${path}\0`).join(""),
        });
      }
      return {
        tree: written,
        index: yield* out(["hash-object", "-w", "--no-filters", "--", indexPath]),
      };
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
    const commit = (message: string, treeOid: string, parents: ReadonlyArray<string>) =>
      // Another encoding in the user's settings would add a header, which CCloud refuses.
      out(
        [
          "-c",
          "i18n.commitEncoding=UTF-8",
          "commit-tree",
          "--no-gpg-sign",
          ...parents,
          "-m",
          message,
          treeOid,
        ],
        {
          env: COMMIT_IDENTITY,
        },
      );
    const baseTree = yield* out(["rev-parse", `${base.commit}^{tree}`]);
    const start = yield* commit("base", baseTree, []);
    const head = yield* commit("snapshot", tree, ["-p", start]);

    const objects = new Set<string>([start, head, baseTree, tree]);
    for (const root of [baseTree, tree]) {
      const args = ["ls-tree", "-r", "-t", "-z", "--full-tree", root];
      for (const entry of yield* records(topLevel, args)) {
        const tab = entry.indexOf("\t");
        const [, type, oid = ""] = entry.slice(0, tab).split(" ");
        // Trees still name what was left out; only its content stays here.
        if (type === "tree" || (type === "blob" && !isLeftOut(entry.slice(tab + 1)))) {
          objects.add(oid);
        }
      }
    }

    const plain: ReadonlyArray<readonly [string, string]> = [
      [".git/HEAD", yield* store("ref: refs/heads/sandbox\n")],
      [".git/refs/heads/sandbox", yield* store(`${head}\n`)],
      [".git/config", yield* store(HISTORY_CONFIG)],
      [".git/index", index],
      [`.git/${base.ref}`, yield* store(`${start}\n`)],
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

  const freezing = yield* Semaphore.make(1);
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
      const folder = (yield* git(input.cwd, ["rev-parse", "--show-prefix"])).stdout.replace(
        /\/?\r?\n$/,
        "",
      );
      const fromFolder = (entry: string) =>
        NodePath.posix.join(folder, entry).replace(/(?<=.)\/+$/, "");
      const shown = (path: string) => NodePath.posix.relative(folder, path);
      const include = input.include.map(fromFolder);
      const leaveOut = input.leaveOut.map(fromFolder);
      const outside = [...include, ...leaveOut].filter((entry) => /^(\.\.)?(\/|$)/.test(entry));
      if (outside.length > 0) {
        return yield* refuse(
          "unsupported",
          `These paths are outside the checkout: ${named(outside.map(shown))}. Nothing was sent.`,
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
      const tipFiles = new Map(
        (yield* readTree(topLevel, tipTree)).map((file) => [file.path, file]),
      );
      const frozen = yield* readTree(topLevel, tree);

      const leftOut = new Set<string>();
      const leftOutNew = new Set<string>();
      const newFiles: string[] = [];
      const unexplained: string[] = [];
      // Leaving out wins, so naming a folder and one file in it to skip works.
      const leftOutBy = (path: string) => {
        const entry = leaveOut.find((candidate) => covers(candidate, path));
        return entry === undefined || entry === path ? entry : `${entry}/`;
      };
      const isLeftOut = (path: string) => leftOutBy(path) !== undefined;
      const unread = (yield* unreadable(topLevel, tracked)).filter((path) => !isLeftOut(path));
      if (unread.length > 0) {
        const paths = [...new Set(unread)].map(shown);
        return yield* refuse(
          "git",
          `These files or folders cannot be read: ${named(paths)}. Fix their permissions or leave them out. Nothing was sent.`,
          paths,
        );
      }
      const files = frozen.filter(({ path }) => {
        const skipped = leftOutBy(path);
        if (skipped !== undefined) {
          (tracked.has(path) ? leftOut : leftOutNew).add(skipped);
          return false;
        }
        if (tracked.has(path)) return true;
        (include.some((entry) => covers(entry, path)) ? newFiles : unexplained).push(path);
        return true;
      });
      if (unexplained.length > 0) {
        const paths = unexplained.map(shown);
        return yield* refuse(
          "untracked",
          `These files are not in Git yet: ${named(paths)}. Name each one, or its folder, to include or to leave out, then submit again. Nothing was sent.`,
          paths,
        );
      }

      const missing = include.filter((entry) => !files.some(({ path }) => covers(entry, path)));
      if (missing.length > 0) {
        const paths = missing.map(shown);
        return yield* refuse(
          "ignored",
          `Nothing to include at ${named(paths)}: Git ignores it, or it does not exist. Ignored files are never sent. Nothing was sent.`,
          paths,
        );
      }

      const base = input.history === true ? yield* remoteBaseOf(topLevel, tip) : null;
      if (input.history === true && (base === null || tip.length !== 40)) {
        return yield* refuse(
          "unsupported",
          "This job compares with the main branch, but this branch has no commit in common with origin's, or uses SHA-256 object names. Nothing was sent.",
        );
      }
      const baseTree = base === null ? [] : yield* readTree(topLevel, base.commit);
      for (const { path } of baseTree) {
        const skipped = leftOutBy(path);
        if (skipped !== undefined) leftOut.add(skipped);
      }
      const sentOids = new Map(files.map(({ path, oid }) => [path, oid]));
      /** What the base state sends besides: older contents, and files that are gone since. */
      const older = baseTree.filter(
        ({ path, oid }) => !isLeftOut(path) && sentOids.get(path) !== oid,
      );
      const checked: ReadonlyArray<TreeFile> = [...files, ...older];

      const unsupported = [
        ...checked.filter(({ path }) => path.includes("\uFFFD")),
        ...[...files, ...baseTree].filter(({ mode }) => mode === "160000"),
      ];
      if (unsupported.length > 0) {
        const paths = [...new Set(unsupported.map(({ path }) => shown(path)))];
        return yield* refuse(
          "unsupported",
          `A sandbox cannot receive submodules or file names that are not UTF-8 yet: ${named(paths)}. Nothing was sent.`,
          paths,
        );
      }

      const added = [
        ...files.filter(({ path }) => !tipFiles.has(path)),
        ...older.filter(({ path }) => !sentOids.has(path)),
      ];
      if (added.length > 0) {
        const ignored = yield* git(topLevel, ["check-ignore", "--no-index", "-z", "--stdin"], {
          stdin: added.map(({ path }) => `${path}\0`).join(""),
          allowNonZeroExit: true,
          maxOutputBytes: 10_000_000,
        });
        const paths = ignored.stdout
          .split("\0")
          .filter((path) => path !== "")
          .map(shown);
        if (ignored.exitCode > 1 || paths.length > 0) {
          return yield* refuse(
            "ignored",
            `Git ignores these files, so they are not sent: ${named(paths)}. Unstage them or leave them out, then submit again. Nothing was sent.`,
            paths,
          );
        }
      }

      const frozenPaths = new Set(frozen.map(({ path }) => path));
      const snapshot = [
        ...files,
        // As the base has them, so the job sees no change in what it did not get.
        ...baseTree.filter(
          ({ path }) => isLeftOut(path) && tracked.has(path) && frozenPaths.has(path),
        ),
      ];
      const sent = [
        ...files.map((file) => ({ ...file, loose: false })),
        ...(base === null
          ? []
          : yield* historyFiles({ id: input.id, topLevel, base, snapshot, isLeftOut })),
      ];
      const oids = new Set([...sent, ...older].map(({ oid }) => oid));
      const facts = new Map<string, BlobFacts>();
      yield* git(topLevel, ["cat-file", "--batch"], {
        stdin: [...oids].map((oid) => `${oid}\n`).join(""),
        onStdoutChunk: readBatch((oid, fact) => facts.set(oid, fact), {
          scan: oids,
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

      const where = (
        among: ReadonlyArray<TreeFile>,
        test: (fact: BlobFacts, file: TreeFile) => boolean,
      ) => [
        ...new Set(
          among.filter((file) => test(facts.get(file.oid)!, file)).map(({ path }) => shown(path)),
        ),
      ];
      const allowed = (fact: BlobFacts) => input.allow?.has(fact.sha256) === true;
      const inBase =
        base === null ? "" : " A file can also be one that main still has and this branch removed.";
      const privateNames = where(
        checked,
        (fact, { path }) => hasPrivateName(path) && !allowed(fact),
      );
      if (privateNames.length > 0) {
        return yield* refuse(
          "secret",
          `These files usually hold credentials, so nothing was sent: ${named(privateNames)}. Leave them out if the job does not need them.${inBase}`,
          privateNames,
        );
      }
      const secrets = where(checked, (fact) => fact.secret && !allowed(fact));
      if (secrets.length > 0) {
        return yield* refuse(
          "secret",
          `These files seem to contain a key or token, so nothing was sent: ${named(secrets)}. Leave them out if the job does not need them.${inBase}`,
          secrets,
        );
      }
      const lfs = where(checked, (fact) => fact.lfs);
      if (lfs.length > 0) {
        return yield* refuse(
          "unsupported",
          `A sandbox cannot receive Git LFS files yet: ${named(lfs)}. Nothing was sent.`,
          lfs,
        );
      }
      const escaping = where(
        files,
        (fact, { mode, path }) => mode === "120000" && linkEscapes(path, fact.text),
      );
      if (escaping.length > 0) {
        return yield* refuse(
          "unsupported",
          `These links point outside the checkout: ${named(escaping)}. Nothing was sent.`,
          escaping,
        );
      }

      const result = sent.map(({ path, mode, oid, loose }) => {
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
      });
      const large = result.filter(({ size }) => size > MAX_FILE_BYTES).map(({ path }) => path);
      if (large.length > 0) {
        return yield* refuse(
          "unsupported",
          `These files are over 100 MiB: ${named(large.map(shown))}. Leave them out. Nothing was sent.`,
        );
      }
      if (
        result.length > MAX_FILES ||
        result.reduce((total, { size }) => total + size, 0) > MAX_TOTAL_BYTES
      ) {
        return yield* refuse(
          "unsupported",
          "The checkout is over 1 GiB or 60,000 files. Leave out what the job does not need. Nothing was sent.",
        );
      }

      return {
        topLevel,
        dir: folder === "" ? "." : folder,
        baseCommit: tip,
        edited:
          files.length !== tipFiles.size ||
          files.some(({ path, mode, oid }) => {
            const before = tipFiles.get(path);
            return before?.oid !== oid || before.mode !== mode;
          }),
        files: result.toSorted((left, right) => byBytes(left.path, right.path)),
        fileCount: files.length,
        newFiles: newFiles.toSorted(byBytes),
        leftOut: [...leftOut].toSorted(byBytes),
        leftOutNew: [...leftOutNew].toSorted(byBytes),
      };
    },
    // Each one reads and compresses a whole checkout.
    (effect) => freezing.withPermit(effect),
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
