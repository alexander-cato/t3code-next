// oxlint-disable-next-line effecttsgo/node-builtin-import -- statfs and lstat with bigint identity are needed for disposable output.
import * as NodeFSP from "node:fs/promises";
import * as Path from "effect/Path";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestratorResourceInput,
  OrchestratorResourceResult,
} from "@t3tools/contracts/orchestratorResources";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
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
// Versions that allowed one build read `held` and drop `second` on their first save. Going back to
// one loses that lease: its output folder is never deleted, and its build may still be running.
const Saved = Schema.Struct({
  line: Schema.Array(Request),
  held: Schema.NullOr(Held),
  second: Schema.optionalKey(Held),
  pending: Schema.Array(Output),
});
const decodeSaved = Schema.decodeSync(Schema.fromJsonString(Saved));
type Request = typeof Request.Type;
type State = {
  readonly line: ReadonlyArray<Request>;
  readonly held: ReadonlyArray<typeof Held.Type>;
  readonly pending: ReadonlyArray<typeof Output.Type>;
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

// A mount or checkout nested in scratch is outside the build's disposal authority.
const disposable = async (dir: string, device: bigint): Promise<boolean> => {
  const entries = await NodeFSP.opendir(dir);
  for await (const entry of entries) {
    if (protectedName.test(entry.name)) return false;
    if (!entry.isDirectory()) continue;
    const child = dir + "/" + entry.name;
    const info = await NodeFSP.lstat(child, { bigint: true });
    if (!info.isDirectory() || info.dev !== device || !(await disposable(child, device)))
      return false;
  }
  return true;
};

const identity = async (dir: string) => {
  const info = await NodeFSP.lstat(dir, { bigint: true });
  if (!info.isDirectory() || (await NodeFSP.realpath(dir)) !== dir)
    throw invalid("Unsafe build output directory.");
  return [info.dev, info.ino, info.birthtimeNs].join("-");
};

export const makeBuildQueue = Effect.fn("BuildQueue.make")(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const threads = yield* ThreadManagementService;
  const runner = yield* ProcessRunner.make();
  const measure = yield* BuildDisk;
  const host = yield* HostResources.HostResources;
  const probes = yield* HostResources.HostSystemProbes;
  const lock = yield* Semaphore.make(1);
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
      const { line, held, second, pending } = decodeSaved(await NodeFSP.readFile(file, "utf8"));
      return { line, held: [held, second].filter((lease) => lease != null), pending };
    } catch (error) {
      if (!missing(error)) throw error;
      return { line: [], held: [], pending: [] };
    }
  });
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
        const { line, held, pending } = next;
        const saved: typeof Saved.Type = {
          line,
          held: held[0] ?? null,
          ...(held[1] ? { second: held[1] } : {}),
          pending,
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
      return next;
    });
  const writeReserve = () =>
    NodeFSP.writeFile(reserveFile, new Uint8Array(1024 * 1024), { flag: "wx", mode: 0o600 });
  const restoreReserve = Effect.promise(() =>
    writeReserve().catch(async (e) => {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST"))
        await NodeFSP.unlink(reserveFile).catch(() => undefined);
    }),
  );
  const clean = Effect.fn("BuildQueue.clean")(
    function* (output: typeof Output.Type) {
      if (protectedRoot) return true;
      const dir = directory(output.folder);
      const check = io(async () => {
        try {
          return (await identity(dir)) === output.identity;
        } catch (e) {
          if (missing(e)) return false;
          throw e;
        }
      });
      if (!(yield* check)) return true;
      if (!(yield* io(() => disposable(dir, BigInt(output.identity.split("-")[0]!))))) return true;
      const probe = yield* runner.run({
        command: "/bin/sh",
        args: ["-c", 'ulimit -n 256; exec lsof -nP -Fp +D "$1"', "lsof", dir],
        timeout: "20 seconds",
        maxOutputBytes: 4096,
      });
      if (probe.code !== 1 || probe.stdout || probe.stderr || !(yield* check)) return false;
      yield* io(() => NodeFSP.rm(dir, { recursive: true }));
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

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
      let state = current ?? (yield* load);
      current = state;
      const now = yield* Clock.currentTimeMillis;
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
          pending: keep
            ? state.pending
            : [...state.pending, { folder: held.folder, identity: held.identity }],
        });
        if (!state.held.length) yield* io(dropReserve);
      }
      const pending = state.pending[0];
      if (pending) {
        const removed = yield* clean(pending);
        if (removed || state.pending.length > 1)
          state = yield* save({
            ...state,
            pending: removed ? state.pending.slice(1) : [...state.pending.slice(1), pending],
          });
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
      return { status: "listed", leases, queue };
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );
  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        if (!current || current.held.length || current.line.length || current.pending.length)
          yield* update(undefined).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Build queue reconciliation failed", { cause }),
            ),
          );
        yield* Effect.sleep("30 seconds");
      }),
    ),
  );
  return update;
});
