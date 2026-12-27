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
});
const Output = Schema.Struct({ folder: Request.fields.leaseId, identity: Schema.String });
const State = Schema.Struct({
  line: Schema.Array(Request),
  held: Schema.NullOr(
    Schema.Struct({
      ...Request.fields,
      ...Output.fields,
      until: Schema.Number,
      confirmed: Schema.Boolean,
      wake: Schema.Boolean,
      warned: Schema.Boolean,
    }),
  ),
  pending: Schema.Array(Output),
});
const decodeState = Schema.decodeSync(Schema.fromJsonString(State));
type State = typeof State.Type;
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
      return decodeState(await NodeFSP.readFile(file, "utf8"));
    } catch (error) {
      if (!missing(error)) throw error;
      return { line: [], held: null, pending: [] };
    }
  });
  const write = yield* QueueWrite;
  const save = (next: State, onFull?: () => Promise<void>) =>
    io(async () => {
      await NodeFSP.mkdir(config.stateDir, { recursive: true });
      const tmp = file + ".tmp";
      await NodeFSP.unlink(tmp).catch((error) => {
        if (!missing(error)) throw error;
      });
      const commit = async () => {
        await write(tmp, JSON.stringify(next));
        await NodeFSP.rename(tmp, file);
      };
      try {
        await commit();
      } catch (error) {
        if (!onFull || !(error instanceof Error && "code" in error && error.code === "ENOSPC"))
          throw error;
        await onFull();
        await NodeFSP.unlink(tmp).catch((e) => {
          if (!missing(e)) throw e;
        });
        await commit();
      }
      current = next;
      return next;
    });
  const reserveFile = file + ".reserve";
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
      const owns = state.held?.threadId === id && state.held !== null;
      if (
        release &&
        ![...state.line, state.held].some(
          (r) => r && r.threadId === id && r.leaseId === input.leaseId,
        )
      )
        return yield* invalid("No matching build reservation owned by this thread.");
      const stale = Effect.fn("BuildQueue.stale")(function* (entry: typeof Request.Type) {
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
      const held = state.held;
      if (held && (held.until <= now || (yield* stale(held)))) {
        const keep = (release && owns ? input.keepOutput : undefined) ?? held.keepOutput;
        // Leave space for the durable handoff even if the build consumes the last free blocks.
        state = yield* save(
          {
            ...state,
            held: null,
            pending: keep
              ? state.pending
              : [...state.pending, { folder: held.folder, identity: held.identity }],
          },
          () => NodeFSP.unlink(reserveFile),
        );
        yield* io(() =>
          NodeFSP.unlink(reserveFile).catch((e) => {
            if (!missing(e)) throw e;
          }),
        );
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
      const line = yield* Effect.filter(state.line, (r) => stale(r).pipe(Effect.map((v) => !v)));
      if (line.length !== state.line.length) state = yield* save({ ...state, line });
      const readDisk = io(async () => {
        if (protectedRoot) throw invalid("Protected output root.");
        await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
        await identity(root);
        return measure(root);
      }).pipe(Effect.orElseSucceed(() => null));
      if (reserve && owner) {
        const prior =
          state.held?.threadId === id ? state.held : state.line.find((r) => r.threadId === id);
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
        };
        if (state.held?.threadId === id && state.held) {
          const available = yield* readDisk;
          const required = state.held.confirmed ? stopFreeGiB : minFreeGiB;
          if (available === null || available < required)
            return yield* invalid(
              `Cannot renew. ${available ?? "Unknown"} GiB free, need ${required} GiB. Existing lease is unchanged.`,
            );
          state = yield* save({
            ...state,
            held: { ...state.held, ...request, confirmed: true, until: now + 3600000 },
          });
        } else
          state = yield* save({
            ...state,
            line: prior
              ? state.line.map((r) => (r === prior ? request : r))
              : [...state.line, request],
          });
      }
      const freeGiB = state.held || state.line.length ? yield* readDisk : null;
      const first = state.line[0];
      if (!state.held && first && freeGiB !== null && freeGiB >= first.minFreeGiB) {
        const folder = "build-" + (yield* randomUuidV4);
        const dir = directory(folder);
        const token = yield* io(async () => {
          await NodeFSP.unlink(reserveFile).catch((e) => {
            if (!missing(e)) throw e;
          });
          await NodeFSP.writeFile(reserveFile, new Uint8Array(1024 * 1024), {
            flag: "wx",
            mode: 0o600,
          });
          await NodeFSP.mkdir(dir, { mode: 0o700 });
          return identity(dir);
        });
        state = yield* save({
          ...state,
          line: state.line.slice(1),
          held: {
            ...first,
            folder,
            identity: token,
            until: now + 3600000,
            confirmed: reserve && first.threadId === id,
            wake: !(reserve && first.threadId === id),
            warned: false,
          },
        });
      }
      const active = state.held;
      if (active) {
        const warn = freeGiB === null || freeGiB < active.stopFreeGiB;
        if (active.wake || (warn && !active.warned)) {
          const key = active.leaseId + (active.wake ? "-ready" : "-low");
          const commandId = CommandId.make(key);
          const text = active.wake
            ? "CCode admitted your queued build. Recheck t3_resource reserve for the current lease and outputDir before building."
            : `CCode build disk warning. ${freeGiB ?? "Unknown"} GiB free, floor ${active.stopFreeGiB} GiB. Pause your build safely and release the lease.`;
          const targetRunId = active.wake
            ? null
            : yield* threads.getThreadShell(active.threadId).pipe(
                Effect.map((s) => s?.activeRunId),
                Effect.orElseSucceed(() => null),
              );
          const deliver = (steer: RunId | null | undefined) => {
            const deliveryId = steer ? CommandId.make(key + "-steer") : commandId;
            return Effect.isSuccess(
              threads.dispatch({
                type: "message.dispatch",
                commandId: deliveryId,
                threadId: active.threadId,
                messageId: MessageId.make("message:" + key),
                text,
                attachments: [],
                ...(!active.wake
                  ? {
                      notification: {
                        source: { kind: "command" as const },
                        outcome: "updated" as const,
                        summary: text,
                      },
                    }
                  : {}),
                dispatchMode: steer
                  ? { type: "steer_active", targetRunId: steer }
                  : { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
              }),
            );
          };
          const sent =
            (yield* threads.hasAcceptedReceipt(commandId)) ||
            (yield* threads.hasAcceptedReceipt(CommandId.make(key + "-steer"))) ||
            (targetRunId && (yield* deliver(targetRunId))) ||
            (yield* deliver(null));
          if (sent)
            state = yield* save({
              ...state,
              held: { ...active, wake: false, warned: !active.wake },
            });
        }
      }
      if (release) return { status: "released" };
      const queue = state.line.map(
        ({ leaseId, threadId, projectId, minFreeGiB, stopFreeGiB }, index) => ({
          leaseId,
          threadId,
          projectId,
          minFreeGiB,
          stopFreeGiB,
          position: index + 1,
          freeGiB,
          reason:
            freeGiB === null
              ? "Cannot measure build disk space."
              : freeGiB < minFreeGiB
                ? `${freeGiB} GiB free, need ${minFreeGiB} GiB.`
                : "Waiting for the build slot.",
        }),
      );
      const lease = active
        ? {
            kind: "build" as const,
            leaseId: active.leaseId,
            threadId: active.threadId,
            projectId: active.projectId,
            keepOutput: active.keepOutput,
            outputDir: directory(active.folder),
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.until)),
            disk: { minFreeGiB: active.minFreeGiB, stopFreeGiB: active.stopFreeGiB, freeGiB },
          }
        : null;
      if (reserve) {
        if (lease?.threadId === id && lease) return { status: "reserved", ...lease };
        const waiting = queue.find((r) => r.threadId === id);
        if (!waiting) return yield* invalid("Build request cancelled.");
        return { status: "queued", ...waiting };
      }
      return { status: "listed", leases: lease ? [lease] : [], queue };
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );
  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        if (!current || current.held || current.line.length || current.pending.length)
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
