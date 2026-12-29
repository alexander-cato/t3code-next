// oxlint-disable-next-line effecttsgo/node-builtin-import -- statfs and lstat with bigint identity are needed for disposable output.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- used by plain async folder checks beside the statfs and lstat calls.
import * as NodePath from "node:path";
import * as Path from "effect/Path";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestratorResourceInput,
  OrchestratorResourceResult,
} from "@t3tools/contracts/orchestratorResources";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ServerConfig } from "../config.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import { MOUNT_TABLE, parseMountPoints, unpatchedFs } from "../vcs/worktreeContentsWorker.ts";

const Request = Schema.Struct({
  leaseId: Schema.String.check(Schema.isPattern(/^build-[a-f0-9-]{36}$/)),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  projectId: ProjectId,
  minFreeGiB: Schema.Finite,
  stopFreeGiB: Schema.Finite,
  keepOutput: Schema.Boolean,
  // Absent in state saved before a second build was possible. Absent counts as native.
  native: Schema.optionalKey(Schema.Boolean),
});
const Output = Schema.Struct({ folder: Request.fields.leaseId, identity: Schema.String });
const Held = Schema.Struct({
  ...Request.fields,
  ...Output.fields,
  until: Schema.Number,
  confirmed: Schema.Boolean,
  wake: Schema.Boolean,
  warned: Schema.Boolean,
  // The current low-disk episode, saved before its warning is sent so a restart reuses its ID.
  low: Schema.optionalKey(Schema.Struct({ at: Schema.Number, floor: Schema.Number })),
});
const Kept = Schema.Struct({
  ...Output.fields,
  reason: Schema.String,
  // Null for output its owner asked to keep.
  retryAt: Schema.NullOr(Schema.Number),
  /** Checks in a row that did not end in deletion. */
  failures: Schema.optionalKey(Schema.Number),
  /** When CCode first saw this folder without a reservation. */
  foundAt: Schema.optionalKey(Schema.Number),
});
// Versions that allowed one build read `held` and drop `second` on their first save. Going back to
// one loses that lease while its build may still be running. Its output folder stays, and the next
// update finds it without a reservation.
const Saved = Schema.Struct({
  line: Schema.Array(Request),
  held: Schema.NullOr(Held),
  second: Schema.optionalKey(Held),
  pending: Schema.Array(Output),
  // Apart from `pending`, because older versions delete everything listed there.
  kept: Schema.optionalKey(Schema.Array(Kept)),
});
const isFailure = Schema.is(OrchestratorMcpFailure);
const isFolder = Schema.is(Request.fields.leaseId);
const decodeSaved = Schema.decodeSync(Schema.fromJsonString(Saved));
type Request = typeof Request.Type;
type State = {
  readonly line: ReadonlyArray<Request>;
  readonly held: ReadonlyArray<typeof Held.Type>;
  readonly pending: ReadonlyArray<typeof Output.Type>;
  readonly kept: ReadonlyArray<typeof Kept.Type>;
};
type Owner = { id: ThreadId; projectId: ProjectId; activeRunId: RunId | null };
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const io = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: () =>
      invalid("CCode could not verify or save the build queue. Check the server storage."),
  });
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
export class QueueWrite extends Context.Reference<(file: string, data: string) => Promise<void>>(
  "t3/BuildQueueWrite",
  {
    defaultValue: () => (file, data) => NodeFSP.writeFile(file, data, { mode: 0o600, flag: "wx" }),
  },
) {}
export class BuildDisk extends Context.Reference<(directory: string) => Promise<number>>(
  "t3/BuildDisk",
  {
    defaultValue: () => async (directory) => {
      const stats = await NodeFSP.statfs(directory);
      return Math.floor((stats.bavail * stats.bsize * 100) / 2 ** 30) / 100;
    },
  },
) {}

/** Whether a program has files in the folder open, or null when that cannot be told. */
export class BuildOpenFiles extends Context.Reference<
  (
    directory: string,
    run: ProcessRunner.ProcessRunner["Service"]["run"],
  ) => Effect.Effect<boolean | null>
>("t3/BuildOpenFiles", {
  defaultValue: () => (directory, run) =>
    run({
      command: "/bin/sh",
      args: ["-c", 'ulimit -n 256; exec lsof -nP -Fp +D "$1"', "lsof", directory],
      timeout: "20 seconds",
      maxOutputBytes: 4096,
    }).pipe(
      Effect.map(({ stdout, stderr, code }) =>
        stdout ? true : code === 1 && !stderr ? false : null,
      ),
      Effect.orElseSucceed(() => null),
    ),
}) {}

const LEASE_MS = 60 * 60_000;
// A build that just started does not show in the one-minute load average yet.
const SETTLE_MS = 2 * 60_000;
const MIN_BUILD_GIB = 5;
// Free space hovering around the floor is one low-disk episode, so it warns once.
const RECOVERY_GIB = 1;
const MAX_LOAD_PER_CPU = 0.75;
const MIN_MEMORY_SHARE = 0.25;
const MIN_MEMORY_BYTES = 8 * 2 ** 30;

/** Disk a build may still write. Agents often ask for no headroom, so it is never below 5 GiB. */
const budget = (request: Request) =>
  Math.max(MIN_BUILD_GIB, request.minFreeGiB - request.stopFreeGiB);
const isNative = (request: Pick<Request, "native">) => request.native !== false;
const NATIVE_HINT =
  "If yours compiles no native code, such as a JavaScript test suite, call reserve again now with native false. You keep your place. If unsure, wait.";

/** Free space that lets every build use its whole budget and still end above the highest floor. */
const requiredGiB = (request: Request, others: ReadonlyArray<Request>) => {
  if (!others.length) return request.minFreeGiB;
  const all = [request, ...others];
  const total =
    all.reduce((sum, build) => sum + budget(build), 0) +
    Math.max(...all.map((build) => build.stopFreeGiB));
  return Math.round(total * 100) / 100;
};

const protectedName =
  /^(?:\.git|worktrees?|library|reports?|userdata|cleanshot(?: .*|$)|backups?|snapshots?|vms?|devices|coresimulator|.*\.(?:vmwarevm|pvm|utm|avd|sparsebundle))$/i;

const MINUTE_MS = 60_000;
const MAX_RETRY_MS = 6 * 60 * MINUTE_MS;
const UNCLAIMED_MS = 7 * 24 * 60 * MINUTE_MS;
const unclaimed = (deleteAt: number) => ({
  reason: `No build reservation names this folder. CCode deletes it after ${DateTime.formatIso(
    DateTime.makeUnsafe(deleteAt),
  )
    .slice(0, 16)
    .replace("T", " ")} UTC unless something in it changes. Rename it to keep it.`,
  retryAt: deleteAt,
});

/** Without `retryAt`, the check failed or found something to protect, and the wait grows. */
type Left = { readonly reason: string; readonly retryAt?: number };

/**
 * Why this folder is not CCode's to delete, or null, with the time of its newest change.
 * Tests and package managers create repositories and folders such as `Library` deep inside. At the
 * top level, the same names mean someone put their own work there. Also lists the folders that
 * must be made writable before their contents can be deleted.
 */
const inspect = async (root: string, platform: NodeJS.Platform) => {
  const fs = unpatchedFs().promises;
  const rootInfo = await fs.lstat(root, { bigint: true });
  const readOnly: Array<string> = [];
  let changedAt = Number(rootInfo.ctimeMs);
  const uid = process.getuid?.();
  const isReadOnly = (info: typeof rootInfo) =>
    uid !== undefined && info.uid === BigInt(uid) && (info.mode & 0o200n) === 0n;
  const isOutside = async (target: string) => {
    const real = await fs.realpath(target).catch((error) => {
      if (!missing(error)) throw error;
      return target;
    });
    return !real.startsWith(root + NodePath.sep);
  };
  const visit = async (dir: string): Promise<string | null> => {
    const inWorktrees = NodePath.basename(NodePath.dirname(dir)) === "worktrees";
    for await (const entry of await fs.opendir(dir)) {
      if (dir === root && protectedName.test(entry.name))
        return `It has "${entry.name}" at its top level, which may be someone's own work.`;
      const target = NodePath.join(dir, entry.name);
      const info = await fs.lstat(target, { bigint: true });
      changedAt = Math.max(changedAt, Number(info.ctimeMs));
      const place = `"${NodePath.relative(root, target)}"`;
      if (info.isDirectory()) {
        if (info.dev !== rootInfo.dev) return `Another disk is mounted at ${place}.`;
        if (isReadOnly(info)) readOnly.push(target);
        const reason = await visit(target);
        if (reason) return reason;
      } else if (entry.name === ".git") {
        const link = info.isFile()
          ? /^gitdir: (.+)/.exec(await fs.readFile(target, "utf8"))?.[1]?.trim()
          : target;
        if (link && (await isOutside(NodePath.resolve(dir, link))))
          return `${place} belongs to a Git worktree of a repository outside this folder.`;
      } else if (inWorktrees && entry.name === "gitdir" && info.isFile()) {
        const checkout = NodePath.resolve(dir, (await fs.readFile(target, "utf8")).trim());
        // Also when it is missing: its disk may only be disconnected.
        if (await isOutside(checkout))
          return `${place} is the repository of a Git worktree outside this folder, at "${checkout}".`;
      }
    }
    return null;
  };
  if ((await fs.lstat(NodePath.dirname(root), { bigint: true })).dev !== rootInfo.dev)
    return { reason: "Another disk is mounted at this folder.", changedAt, readOnly };
  // A Linux bind mount has the folder's own device number, and deleting would empty what it shows.
  const mounts = await fs.readFile(MOUNT_TABLE, "utf8").catch((error) => {
    if (platform === "linux" || !missing(error)) throw error;
    return "";
  });
  const mount = parseMountPoints(mounts).find((at) => `${at}/`.startsWith(`${root}/`));
  if (mount !== undefined) {
    const place = mount === root ? "this folder" : `"${NodePath.relative(root, mount)}"`;
    return { reason: `Another folder is mounted at ${place}.`, changedAt, readOnly };
  }
  if (isReadOnly(rootInfo)) readOnly.push(root);
  return { reason: await visit(root), changedAt, readOnly };
};

/** Only folders: a file's mode can be shared with a hard link elsewhere, and deleting it needs none. */
const makeWritable = async (dir: string) => {
  const { constants, promises } = unpatchedFs();
  const handle = await promises.open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.chmod(((await handle.stat()).mode & 0o777) | 0o700);
  } finally {
    await handle.close();
  }
};

const identity = async (dir: string) => {
  const info = await NodeFSP.lstat(dir, { bigint: true });
  if (!info.isDirectory() || (await NodeFSP.realpath(dir)) !== dir)
    throw invalid("Unsafe build output directory.");
  return [info.dev, info.ino, info.birthtimeNs].join("-");
};
// The device number can change when the computer restarts. The folder's own numbers do not.
const isSameFolder = (left: string, right: string) =>
  left.slice(left.indexOf("-")) === right.slice(right.indexOf("-"));

export const makeBuildQueue = Effect.fn("BuildQueue.make")(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const threads = yield* ThreadManagementService;
  const runner = yield* ProcessRunner.make();
  const measure = yield* BuildDisk;
  const host = yield* HostResources.HostResources;
  const probes = yield* HostResources.HostSystemProbes;
  const hasOpenFiles = yield* BuildOpenFiles;
  const platform = yield* HostProcess.Platform;
  const lock = yield* Semaphore.make(1);
  const sweepLock = yield* Semaphore.make(1);
  const file = path.join(config.stateDir, "build-queue.json");
  const root = path.join(
    yield* Effect.promise(() =>
      NodeFSP.realpath(config.baseDir).catch(() => path.resolve(config.baseDir)),
    ),
    config.stateDir.endsWith("userdata") ? "build-output" : "dev-build-output",
  );
  const directory = (id: string) => path.join(root, id);
  const protectedRoot = root.split(path.sep).some((part) => protectedName.test(part));
  let current: State | undefined;
  const load = io(async (): Promise<State> => {
    try {
      const { line, held, second, pending, kept } = decodeSaved(
        await NodeFSP.readFile(file, "utf8"),
      );
      return {
        line,
        held: [held, second].filter((lease) => lease != null),
        pending,
        kept: kept ?? [],
      };
    } catch (error) {
      if (!missing(error)) throw error;
      return { line: [], held: [], pending: [], kept: [] };
    }
  });
  const keptOutput = (state: State) =>
    state.kept.map(({ folder, reason }) => ({ outputDir: directory(folder), reason }));
  // Beside the folders, where people and agents look for what fills the disk.
  const keptFile = path.join(root, "why-these-folders-remain.txt");
  let explained: string | undefined;
  const explain = async (state: State) => {
    const text = keptOutput(state)
      .map(({ outputDir, reason }) => `${path.basename(outputDir)}: ${reason}\n`)
      .join("");
    if (text === explained) return;
    await (text ? NodeFSP.writeFile(keptFile, text) : NodeFSP.rm(keptFile, { force: true }));
    explained = text;
  };
  const write = yield* QueueWrite;
  // Space for the durable handoff even if a build consumes the last free blocks.
  const reserveFile = file + ".reserve";
  const dropReserve = () =>
    NodeFSP.unlink(reserveFile).catch((e) => {
      if (!missing(e)) throw e;
    });
  /** On a full disk this spends the reserve and retries once, unless `keepReserve` is set. */
  const save = (next: State, keepReserve = false) =>
    io(async () => {
      await NodeFSP.mkdir(config.stateDir, { recursive: true });
      const tmp = file + ".tmp";
      await NodeFSP.unlink(tmp).catch((error) => {
        if (!missing(error)) throw error;
      });
      const commit = async () => {
        const { line, held, pending, kept } = next;
        const saved: typeof Saved.Type = {
          line,
          held: held[0] ?? null,
          ...(held[1] ? { second: held[1] } : {}),
          pending,
          ...(kept.length ? { kept } : {}),
        };
        await write(tmp, JSON.stringify(saved));
        await NodeFSP.rename(tmp, file);
      };
      try {
        await commit();
      } catch (error) {
        if (keepReserve || !(error instanceof Error && "code" in error && error.code === "ENOSPC"))
          throw error;
        await dropReserve();
        await NodeFSP.unlink(tmp).catch((e) => {
          if (!missing(e)) throw e;
        });
        await commit();
      }
      current = next;
      // The record above is what counts.
      await explain(next).catch(() => undefined);
      return next;
    });
  /** For cleanup records, which this run can act on even while the disk is too full to save them. */
  const record = (next: State) =>
    save(next).pipe(
      Effect.orElseSucceed(() => {
        current = next;
        return next;
      }),
    );
  const writeReserve = () =>
    NodeFSP.writeFile(reserveFile, new Uint8Array(1024 * 1024), { flag: "wx", mode: 0o600 });
  const restoreReserve = Effect.promise(() =>
    writeReserve().catch(async (e) => {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST"))
        await NodeFSP.unlink(reserveFile).catch(() => undefined);
    }),
  );
  /** Deletes the folder and returns null, or says why it is still there and when to look again. */
  const clean = Effect.fn("BuildQueue.clean")(
    function* (
      output: typeof Output.Type & { readonly foundAt?: number },
      now: number,
    ): Effect.fn.Return<Left | null, OrchestratorMcpFailure> {
      if (protectedRoot) return { reason: "CCode's data folder is in a protected place." };
      const dir = directory(output.folder);
      const check = io(async () => {
        try {
          return isSameFolder(await identity(dir), output.identity) ? "same" : "replaced";
        } catch (e) {
          if (missing(e)) return "gone";
          if (isFailure(e)) return "replaced";
          throw e;
        }
      });
      const replaced = { reason: "Something else now has this folder's name." };
      const before = yield* check;
      if (before === "gone") return null;
      if (before === "replaced") return replaced;
      const look = io(async () => {
        const { reason, changedAt, readOnly } = await inspect(dir, platform);
        const deleteAt =
          output.foundAt === undefined ? now : Math.max(output.foundAt, changedAt) + UNCLAIMED_MS;
        const left: Left | null = reason ? { reason } : deleteAt > now ? unclaimed(deleteAt) : null;
        return { left, changedAt, readOnly };
      });
      const first = yield* look;
      if (first.left) return first.left;
      const isOpen = yield* hasOpenFiles(dir, runner.run);
      if (isOpen === null) return { reason: "CCode could not tell whether its files are in use." };
      if (isOpen) return { reason: "A program has files in it open." };
      // The check above can take a while, and it misses a file that was edited and closed again.
      const last = yield* look;
      if (last.left) return last.left;
      if (last.changedAt !== first.changedAt)
        return { reason: "Something in it changed while CCode was checking it." };
      if ((yield* check) !== "same") return replaced;
      return yield* io(async () => {
        for (const folder of last.readOnly) await makeWritable(folder);
        await unpatchedFs().promises.rm(dir, { recursive: true });
      }).pipe(
        Effect.as(null),
        Effect.orElseSucceed((): Left => ({ reason: "CCode could not delete all of it." })),
      );
    },
    (effect) =>
      Effect.orElseSucceed(effect, (): Left => ({ reason: "CCode could not check this folder." })),
  );

  /** Checks one folder. The queue stays free meanwhile, because a check can take a while. */
  const sweep = Effect.fn("BuildQueue.sweep")(function* () {
    const now = yield* Clock.currentTimeMillis;
    // Rechecks wait for output that just became free to delete.
    const output: (typeof Output.Type & Partial<typeof Kept.Type>) | undefined =
      current?.pending[0] ??
      current?.kept.find(({ retryAt }) => retryAt !== null && retryAt <= now);
    if (!output) return;
    const { folder, identity, foundAt } = output;
    const left = yield* clean(output, now);
    if (left && left.reason !== output.reason)
      yield* Effect.logWarning("Kept a build output folder", { folder, reason: left.reason });
    const failures = left && left.retryAt === undefined ? (output.failures ?? 0) + 1 : 0;
    yield* Effect.suspend(() => {
      if (!current) return Effect.void;
      const isOther = (other: typeof Output.Type) => other.folder !== folder;
      const kept = current.kept.filter(isOther);
      if (left)
        kept.push({
          folder,
          identity,
          reason: left.reason,
          retryAt: left.retryAt ?? now + Math.min(MINUTE_MS * 2 ** (failures - 1), MAX_RETRY_MS),
          ...(failures ? { failures } : {}),
          ...(foundAt === undefined ? {} : { foundAt }),
        });
      return record({ ...current, pending: current.pending.filter(isOther), kept });
    }).pipe(Effect.uninterruptible, lock.withPermits(1));
  }, sweepLock.withPermits(1));

  /**
   * Puts output folders on record that no reservation names, such as after a crash. Older versions
   * did not record the output an agent asked to keep, so each waits from when it was found.
   */
  const claim = Effect.fn("BuildQueue.claim")(function* (state: State, now: number) {
    if (protectedRoot) return state;
    const before = state.kept;
    const kept = yield* io(async () => {
      const names = await NodeFSP.readdir(root);
      const known = [...state.held, ...state.pending, ...before];
      const kept = before.filter(({ folder }) => names.includes(folder));
      for (const folder of names) {
        if (!isFolder(folder) || known.some((output) => output.folder === folder)) continue;
        const token = await identity(directory(folder)).catch(() => null);
        if (token)
          kept.push({
            folder,
            identity: token,
            ...unclaimed(now + UNCLAIMED_MS),
            retryAt: now,
            foundAt: now,
          });
      }
      return kept;
    }).pipe(Effect.orElseSucceed(() => before));
    const isUnchanged =
      kept.length === before.length && kept.every((output, index) => output === before[index]);
    return isUnchanged ? state : yield* record({ ...state, kept });
  });

  /** Why `next` cannot run beside the active build, or null when there is room. */
  const secondBlocked = Effect.fn("BuildQueue.secondBlocked")(function* (
    next: Request,
    active: typeof Held.Type,
    freeGiB: number,
  ) {
    if (isNative(next) && isNative(active)) return "Waiting for the active native build.";
    const required = requiredGiB(next, [active]);
    if (freeGiB < required)
      return `${freeGiB} GiB free, need ${required} GiB to run beside the active build.`;
    const { cpuCount, availableMemoryBytes, totalMemoryBytes } = yield* host.read;
    // Windows always reports a load of zero.
    const load = probes.loadavg()[0] ?? 0;
    if (!(load > 0 && cpuCount > 0 && totalMemoryBytes > 0))
      return "Cannot measure machine load or memory, so one build runs at a time.";
    if (load > cpuCount * MAX_LOAD_PER_CPU) return "The machine is too busy for a second build.";
    if (availableMemoryBytes < Math.max(MIN_MEMORY_BYTES, totalMemoryBytes * MIN_MEMORY_SHARE))
      return "Not enough free memory for a second build.";
    return null;
  });

  /** Why the head of the line cannot start yet, or null when it can. */
  const waitReason = Effect.fn("BuildQueue.waitReason")(function* (
    { held, pending }: State,
    first: Request,
    freeGiB: number | null,
    now: number,
  ) {
    if (freeGiB === null) return "Cannot measure build disk space.";
    const [running] = held;
    if (!running)
      return freeGiB < first.minFreeGiB
        ? `${freeGiB} GiB free, need ${first.minFreeGiB} GiB.`
        : null;
    if (held.length > 1) return "Waiting for the build slot.";
    const full = yield* secondBlocked(first, running, freeGiB);
    if (full) return full;
    if (!running.confirmed || running.until - LEASE_MS + SETTLE_MS > now)
      return "Waiting to see how much of the machine the active build uses.";
    return pending.length ? "Waiting for an earlier build's output to be cleaned up." : null;
  });

  const update = Effect.fn("BuildQueue.update")(
    function* (
      call:
        | undefined
        | {
            owner: Owner;
            input: OrchestratorResourceInput;
          },
    ): Effect.fn.Return<OrchestratorResourceResult, OrchestratorMcpFailure> {
      const now = yield* Clock.currentTimeMillis;
      let state = current ?? (yield* claim(yield* load, now));
      current = state;
      const { owner, input } = call ?? {};
      const id = owner?.id;
      const release = input?.action === "release";
      const reserve = input?.action === "reserve";
      if (
        release &&
        ![...state.line, ...state.held].some(
          (r) => r.threadId === id && r.leaseId === input.leaseId,
        )
      )
        return yield* invalid("No matching build reservation owned by this thread.");
      const stale = Effect.fn("BuildQueue.stale")(function* (entry: Request) {
        if (release && entry.leaseId === input.leaseId) return true;
        if (entry.runId) {
          const stopped = yield* threads
            .getProjectThreadRecords(entry, ["runs"], { runIds: [entry.runId] })
            .pipe(
              Effect.map(({ runs }) =>
                runs.some((run) =>
                  ["interrupted", "failed", "cancelled", "rolled_back"].includes(run.status),
                ),
              ),
              Effect.orElseSucceed(() => false),
            );
          if (stopped) return true;
        }
        return yield* threads.getThreadShell(entry.threadId).pipe(
          Effect.map(
            (s) =>
              !s ||
              s.deletedAt !== null ||
              s.archivedAt !== null ||
              s.latestRunStopRequested === true ||
              ["interrupted", "failed", "cancelled", "rolled_back"].includes(s.status),
          ),
          Effect.orElseSucceed(() => false),
        );
      });
      for (const held of state.held) {
        if (held.until > now && !(yield* stale(held))) continue;
        const keep =
          (release && held.leaseId === input.leaseId ? input.keepOutput : undefined) ??
          held.keepOutput;
        state = yield* save({
          ...state,
          held: state.held.filter((lease) => lease !== held),
          ...(keep
            ? {
                kept: [
                  ...state.kept,
                  {
                    folder: held.folder,
                    identity: held.identity,
                    reason: "The agent that made it asked to keep it.",
                    retryAt: null,
                  },
                ],
              }
            : {
                pending: [...state.pending, { folder: held.folder, identity: held.identity }],
              }),
        });
        if (!state.held.length) yield* io(dropReserve);
      }
      if (state.held.length) yield* restoreReserve;
      const line = yield* Effect.filter(state.line, (r) => stale(r).pipe(Effect.map((v) => !v)));
      if (line.length !== state.line.length) state = yield* save({ ...state, line });
      const readDisk = io(async () => {
        if (protectedRoot) throw invalid("Protected output root.");
        await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
        await identity(root);
        return measure(root);
      }).pipe(Effect.orElseSucceed(() => null));
      if (reserve && owner) {
        const lease = state.held.find((r) => r.threadId === id);
        const prior = lease ?? state.line.find((r) => r.threadId === id);
        const minFreeGiB = input.minFreeGiB ?? prior?.minFreeGiB ?? 18;
        const stopFreeGiB = input.stopFreeGiB ?? prior?.stopFreeGiB ?? Math.min(13, minFreeGiB);
        if (minFreeGiB <= 0 || stopFreeGiB <= 0)
          return yield* invalid("Build thresholds must be positive.");
        if (stopFreeGiB > minFreeGiB)
          return yield* invalid("stopFreeGiB must be at most minFreeGiB.");
        const request = {
          threadId: owner.id,
          runId: owner.activeRunId,
          projectId: owner.projectId,
          leaseId: prior?.leaseId ?? "build-" + (yield* randomUuidV4),
          minFreeGiB,
          stopFreeGiB,
          keepOutput: input.keepOutput ?? prior?.keepOutput ?? false,
          native: input.native ?? prior?.native ?? true,
        };
        const others = state.held.filter((r) => r !== lease);
        if (lease && !lease.confirmed) {
          // Room can vanish between the wake and this call. Give the slot back instead of idling in it.
          const available = yield* readDisk;
          const [other] = others;
          const fits =
            available !== null &&
            available >= minFreeGiB &&
            (!other || (yield* secondBlocked(request, other, available)) === null);
          state = yield* save(
            fits
              ? {
                  ...state,
                  held: state.held.map((r) =>
                    r === lease
                      ? {
                          ...lease,
                          ...request,
                          confirmed: true,
                          wake: false,
                          until: now + LEASE_MS,
                        }
                      : r,
                  ),
                }
              : {
                  ...state,
                  line: [request, ...state.line],
                  held: others,
                  pending: [...state.pending, { folder: lease.folder, identity: lease.identity }],
                },
          );
        } else if (lease) {
          if (request.native && !isNative(lease) && others.some(isNative))
            return yield* invalid(
              "Another native build is active. Release this lease and reserve again to wait for it.",
            );
          const available = yield* readDisk;
          // The other build was admitted against this lease's budget and floor. Recheck if they grow.
          const required =
            others.length && requiredGiB(request, others) > requiredGiB(lease, others)
              ? Math.max(minFreeGiB, requiredGiB(request, others))
              : minFreeGiB <= lease.minFreeGiB
                ? stopFreeGiB
                : minFreeGiB;
          if (available === null || available < required)
            return yield* invalid(
              `Cannot renew. ${available ?? "Unknown"} GiB free, need ${required} GiB. Existing lease is unchanged.`,
            );
          state = yield* save({
            ...state,
            held: state.held.map((r) =>
              r === lease ? { ...lease, ...request, until: now + LEASE_MS } : r,
            ),
          });
        } else
          // A new request can be retried later. An active build's warning needs the reserve more.
          state = yield* save(
            {
              ...state,
              line: prior
                ? state.line.map((r) => (r === prior ? request : r))
                : [...state.line, request],
            },
            !prior,
          );
      }
      const freeGiB = state.held.length || state.line.length ? yield* readDisk : null;
      // Only the head of the line is ever admitted, so a large request is not passed by small ones.
      const first = state.line[0];
      let blocked = first ? yield* waitReason(state, first, freeGiB, now) : null;
      if (first && blocked === null) {
        const folder = "build-" + (yield* randomUuidV4);
        const dir = directory(folder);
        const token = yield* io(async () => {
          await dropReserve();
          await writeReserve();
          await NodeFSP.mkdir(dir, { mode: 0o700 });
          return identity(dir);
        });
        state = yield* save({
          ...state,
          line: state.line.slice(1),
          held: [
            ...state.held,
            {
              ...first,
              folder,
              identity: token,
              until: now + LEASE_MS,
              confirmed: reserve && first.threadId === id,
              wake: !(reserve && first.threadId === id),
              warned: false,
            },
          ],
        });
        const [next] = state.line;
        blocked = next ? yield* waitReason(state, next, freeGiB, now) : null;
      }
      // Builds share the disk, so crossing the highest floor warns all of them.
      const floor = Math.max(...state.held.map((r) => r.stopFreeGiB));
      const patch = (leaseId: string, change: (held: typeof Held.Type) => typeof Held.Type) =>
        save({ ...state, held: state.held.map((r) => (r.leaseId === leaseId ? change(r) : r)) });
      const isLow = freeGiB === null || freeGiB < floor;
      const recovered = freeGiB !== null && freeGiB >= floor + RECOVERY_GIB;
      for (const { leaseId, ...active } of state.held) {
        // A build warned at the other's higher floor is warned again at its own.
        const crossed =
          freeGiB !== null && freeGiB < active.stopFreeGiB ? active.stopFreeGiB : floor;
        let { low, warned } = active;
        if (recovered && (low || warned))
          state = yield* patch(leaseId, ({ low: _, ...rest }) => ({ ...rest, warned: false }));
        else if (
          isLow &&
          !active.wake &&
          (low ? freeGiB !== null && crossed < low.floor : !warned)
        ) {
          const episode = (low = { at: now, floor: crossed });
          warned = false;
          state = yield* patch(leaseId, (r) => ({ ...r, low: episode, warned: false }));
        }
        if (active.wake || (isLow && low && !warned)) {
          // A build sent back to the line keeps its lease ID, but each admission has its own folder.
          const key = active.wake
            ? `${active.folder}-ready`
            : `${leaseId}-low-${low?.at}-${low?.floor}`;
          const commandId = CommandId.make(key);
          const text = active.wake
            ? `CCode admitted your queued build. Recheck t3_resource reserve for the current lease and outputDir before building.${isNative(active) ? " Pass native false only if it compiles no native code, such as a JavaScript test suite." : ""}`
            : `CCode build disk warning. ${freeGiB ?? "Unknown"} GiB free, floor ${low?.floor} GiB. Pause your build safely and release the lease.`;
          const sent =
            (yield* threads.hasAcceptedReceipt(commandId)) ||
            (yield* Effect.isSuccess(
              threads.dispatch({
                type: "message.dispatch",
                commandId,
                threadId: active.threadId,
                messageId: MessageId.make("message:" + key),
                text,
                attachments: [],
                ...(!active.wake
                  ? {
                      notification: {
                        source: { kind: "command" as const, buildDiskWarning: true as const },
                        outcome: "updated" as const,
                        summary: text,
                      },
                    }
                  : {}),
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
              }),
            ));
          if (sent)
            state = yield* patch(leaseId, (r) => ({
              ...r,
              wake: false,
              warned: !active.wake,
            }));
        }
      }
      if (release) return { status: "released" };
      const queue = state.line.map((request, index) => {
        const reason =
          ((index === 0 || freeGiB === null) && blocked) || "Waiting for the build slot.";
        return {
          leaseId: request.leaseId,
          threadId: request.threadId,
          projectId: request.projectId,
          minFreeGiB: request.minFreeGiB,
          stopFreeGiB: request.stopFreeGiB,
          position: index + 1,
          freeGiB,
          // Anyone in line may have left it out, and only the agent knows what its build compiles.
          reason: isNative(request) ? `${reason} ${NATIVE_HINT}` : reason,
        };
      });
      const leases = state.held.map((active) => ({
        kind: "build" as const,
        leaseId: active.leaseId,
        threadId: active.threadId,
        projectId: active.projectId,
        keepOutput: active.keepOutput,
        outputDir: directory(active.folder),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.until)),
        disk: { minFreeGiB: active.minFreeGiB, stopFreeGiB: active.stopFreeGiB, freeGiB },
      }));
      if (reserve) {
        const lease = leases.find((r) => r.threadId === id);
        if (lease) return { status: "reserved", ...lease };
        const waiting = queue.find((r) => r.threadId === id);
        if (!waiting) return yield* invalid("Build request cancelled.");
        return { status: "queued", ...waiting };
      }
      const kept = keptOutput(state);
      return { status: "listed", leases, queue, ...(kept.length ? { kept } : {}) };
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );
  const sweepSafely = sweep().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Build output cleanup failed", { cause })),
  );
  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        yield* sweepSafely;
        if (!current || current.held.length || current.line.length)
          yield* update(undefined).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Build queue reconciliation failed", { cause }),
            ),
          );
        yield* Effect.sleep("30 seconds");
      }),
    ),
  );
  /** Without a call, runs what the poll above runs. */
  return (call: Parameters<typeof update>[0]) =>
    call ? update(call) : Effect.andThen(sweepSafely, update(undefined));
});
