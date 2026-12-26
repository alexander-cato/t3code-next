// oxlint-disable effecttsgo/node-builtin-import -- No-follow file timestamps need nanosecond precision.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { simulatorAccessPath } from "./SimulatorAccess.ts";
import { SimulatorDaemon, type DeviceHostReady } from "./DeviceHost.ts";
import type { IosInventory } from "./IosSimulator.ts";
import { listIosSimulators } from "./iosSimulators.ts";
import {
  DeviceHostUnavailableError,
  LOCAL_DEVICE_HOST_ID,
  type DeviceError,
  type DeviceSession,
  type DeviceSummary,
  type IosSimulatorCatalog,
} from "@t3tools/contracts/device";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

export type Commit = (
  mutation: Effect.Effect<boolean, DeviceHostUnavailableError>,
) => Effect.Effect<boolean, DeviceError>;

const Release = Schema.Struct({
  at: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  boot: Schema.NonEmptyString,
  receipt: Schema.optional(Schema.String.check(Schema.isUUID())),
  suspended: Schema.optional(Schema.Literal(true)),
  fingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
const Udid = Schema.String.check(Schema.isUUID());
const isUdid = Schema.is(Udid);
const Claim = Schema.fromJsonString(
  Schema.NullOr(
    Schema.Struct({
      id: Udid,
      owner: ThreadId,
      daemon: SimulatorDaemon,
      closing: Schema.optionalKey(Schema.Literal(true)),
      acknowledged: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
);
const decodeClaim = Schema.decodeUnknownEffect(Claim);
const encodeClaim = Schema.encodeEffect(Claim);
const endpoint = Schema.Struct({ udid: Udid });
const decodePairs = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      pairs: Schema.Record(Schema.String, Schema.Struct({ phone: endpoint, watch: endpoint })),
    }),
  ),
);
const validType = /^com\.apple\.CoreSimulator\.SimDeviceType\.[A-Za-z0-9._-]+$/;
const Allocation = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  runtime: Schema.String.check(
    Schema.isPattern(/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-\d+(?:-\d+)*$/),
  ),
  deviceType: Schema.String.check(Schema.isPattern(validType)),
  reservation: Udid,
  reservedUntil: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  // A reservation survives interruption but cannot authorize reuse or deletion.
  copy: Schema.NullOr(
    Schema.Struct({
      id: Udid,
      identity: Schema.NonEmptyString,
      userHeld: Schema.optional(Schema.Literal(true)),
      agentBoot: Schema.optional(Schema.NonEmptyString),
      release: Schema.NullOr(Release),
    }),
  ),
});
type Allocation = typeof Allocation.Type;
const Registry = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), entries: Schema.Array(Allocation) }),
);
const encodeRegistry = Schema.encodeEffect(Registry);
const decodeRegistry = Schema.decodeUnknownEffect(Registry);
const simulatorName = (entry: Allocation) =>
  `CCode Test ${entry.deviceType.split(".").at(-1)} ${entry.reservation}`;
const reservationId = (entry: Allocation) => entry.copy?.id ?? `pending-${entry.reservation}`;
const unpaired = Effect.fn("TestSimulators.unpaired")(function* (
  run: DeviceHostReady["run"],
  id: string,
) {
  const listing = yield* run("xcrun", ["simctl", "list", "pairs", "--json"], { timeoutMs: 10_000 });
  if (listing.code !== 0 || listing.stderr.trim()) return false;
  const pairs = Option.getOrUndefined(decodePairs(listing.stdout));
  return (
    !!pairs &&
    Object.entries(pairs.pairs).every(
      ([key, { phone, watch }]) =>
        isUdid(key) &&
        [phone.udid, watch.udid].every((udid) => udid.toLowerCase() !== id.toLowerCase()),
    )
  );
});

const fileStamp = (location: string, stat: NodeFS.BigIntStats) =>
  JSON.stringify(
    [location, stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs].map(String),
  );

// A database can change in place without changing its size or parent directory.
// ctime also changes on writes that restore mtime. Never follow a guest symlink.
export const fingerprint = (
  root: string,
  boot: string,
  limit = 50_000,
  deadline = performance.now() + 5_000,
  unchangedBefore?: bigint,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const hash = NodeCrypto.createHash("sha256").update(boot);
      let remaining = limit;
      const check = () => !signal.aborted && performance.now() < deadline;
      const pending = [root];
      while (pending.length) {
        if (!check() || --remaining < 0) return;
        const location = pending.pop()!;
        const stat = await NodeFSP.lstat(location, { bigint: true });
        if (
          unchangedBefore !== undefined &&
          (stat.ctimeNs <= 0n || stat.ctimeNs >= unchangedBefore)
        )
          return;
        hash.update(fileStamp(location, stat));
        if (!stat.isDirectory()) continue;
        const children: string[] = [];
        for await (const child of await NodeFSP.opendir(location)) {
          if (!check() || pending.length + children.length >= remaining) return;
          children.push(`${location}/${child.name}`);
        }
        for (const name of children.sort()) pending.push(name);
      }
      return check() ? hash.digest("hex") : undefined;
    },
    catch: (cause) => unavailable("Could not verify test simulator files.", cause),
  }).pipe(
    Effect.timeoutOption(Math.max(0, deadline - performance.now())),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

// Watch through dispatch as an in-place edit can follow the last stat of a nested file.
const watchTree = (root: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        let changed = false;
        const invalidate = () => {
          changed = true;
        };
        const watcher = NodeFS.watch(root, { recursive: true, persistent: false }, invalidate);
        watcher.on("error", invalidate).on("close", invalidate);
        return { changed: () => changed, watcher };
      },
      catch: (cause) => unavailable("Could not observe test simulator changes.", cause),
    }),
    ({ watcher }) => Effect.sync(() => watcher.close()),
  ).pipe(Effect.orElseSucceed(() => undefined));

// simctl reports Shutdown about a second before the simulator finishes flushing its databases.
const settleTree = Effect.fn("TestSimulators.settleTree")(
  function* (root: string) {
    const quietMs = 2_000;
    while (true) {
      const newest = yield* Effect.promise(async (signal) => {
        let latest = 0;
        const pending = [root];
        while (pending.length && !signal.aborted) {
          const location = pending.pop()!;
          const stat = await NodeFSP.lstat(location).catch(() => undefined);
          if (!stat) continue;
          latest = Math.max(latest, stat.ctimeMs);
          if (!stat.isDirectory()) continue;
          for (const name of await NodeFSP.readdir(location).catch(() => []))
            pending.push(`${location}/${name}`);
        }
        return latest;
      });
      const wait = newest + quietMs - (yield* Clock.currentTimeMillis);
      if (wait <= 0) return true;
      yield* Effect.sleep(Math.min(wait, quietMs));
    }
  },
  (effect) => effect.pipe(Effect.timeoutOption(15_000), Effect.map(Option.getOrElse(() => false))),
);

const graceMs = 24 * 60 * 60 * 1000;
const idleMs = 30 * 60 * 1000;
const unavailable = (reason: string, cause?: unknown) =>
  new DeviceHostUnavailableError({ hostId: LOCAL_DEVICE_HOST_ID, reason, cause });

const protectedOwner = (shell: OrchestrationV2ThreadShell, entry: Allocation) =>
  shell.projectId !== entry.projectId ||
  shell.pinnedAt != null ||
  shell.latestRunStopRequested === true ||
  shell.status === "interrupted" ||
  shell.pendingRuntimeRequest !== null ||
  (shell.pendingDecisionCount ?? 0) > 0 ||
  (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
  (shell.runningSubagentCount ?? 0) > 0;

const working = (shell: OrchestrationV2ThreadShell) =>
  shell.activeRunId !== null ||
  shell.activityRunStatus != null ||
  ["queued", "starting", "preparing", "running", "waiting"].includes(shell.status);

type ObserveTree = (
  root: string,
) => Effect.Effect<{ readonly changed: () => boolean } | undefined, never, Scope.Scope>;

export const makeWithObserver = Effect.fn("TestSimulators.make")(function* (
  observe: ObserveTree,
  settle: (root: string) => Effect.Effect<boolean> = settleTree,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "test-simulators");
  const file = path.join(directory, "registry.json");
  const boots = new Map<string, string>();
  const firstUse = new Set<string>();
  const receiptPath = (id: string) => path.join(directory, id + ".release");
  // The server holds the state directory's ownership lock for its lifetime.
  const lock = yield* Semaphore.make(1);
  const registryError = (cause: unknown) =>
    unavailable("Could not verify the CCode test simulator registry.", cause);
  const syncRegistry = Effect.gen(function* () {
    const parent = yield* fs.open(directory, { flag: "r" });
    yield* parent.sync;
  }).pipe(Effect.scoped, Effect.mapError(registryError));

  // Issued only under the settings write semaphore. Re-enabling access must never
  // reactivate the command path from a prior grant, even on the same daemon.
  const accessPath = simulatorAccessPath(path, stateDir);
  const activeGrant = fs.readFileString(accessPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(registryError),
  );
  const grant = Effect.gen(function* () {
    const prior = yield* activeGrant;
    if (prior !== undefined) {
      if (!isUdid(prior)) return yield* registryError("Invalid simulator access grant.");
      return { accessPath, grant: prior };
    }
    const id = yield* random.uuidV4().pipe(Effect.mapError(registryError));
    yield* fs
      .writeFileString(accessPath, id, { flag: "wx", mode: 0o600 })
      .pipe(Effect.mapError(registryError));
    return { accessPath, grant: id };
  });

  // Serialized by the launcher's lock, separately from the allocation. Keep can commit
  // before the old daemon acknowledges close. Never put endpoint credentials in this file.
  type SavedClaim = NonNullable<typeof Claim.Type>;
  const closing = new Map<string, SavedClaim>();
  const claimPath = (id: string) => path.join(directory, id + ".claim");
  const outstanding = Effect.fn("TestSimulators.outstanding")(function* (id: string) {
    if (!isUdid(id)) return null;
    const text = yield* fs.readFileString(claimPath(id)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("null"),
      ),
    );
    const saved = yield* decodeClaim(text);
    if (saved && saved.id !== id) return yield* registryError("Mismatched simulator claim.");
    const ack = closing.get(id);
    if (!ack) return saved;
    if (!saved || !NodeUtil.isDeepStrictEqual({ ...saved, acknowledged: true }, ack))
      return yield* registryError("The simulator claim changed during close.");
    return ack;
  }, Effect.mapError(registryError));
  const writeClaim = Effect.fn("TestSimulators.writeClaim")(function* (
    id: string,
    value: SavedClaim,
  ) {
    if (!isUdid(id)) return yield* registryError("Invalid simulator claim.");
    yield* writeFileStringAtomically({
      filePath: claimPath(id),
      contents: yield* encodeClaim(value),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    yield* syncRegistry;
  }, Effect.mapError(registryError));
  // Keep the exact acknowledgement across a failed parent sync. Retrying must never
  // send the old session name to whichever daemon is running now.
  const acknowledgeClaim = Effect.fn("TestSimulators.acknowledgeClaim")(function* (
    prior: SavedClaim,
  ) {
    const ack = { ...prior, acknowledged: true as const };
    closing.set(prior.id, ack);
    yield* writeClaim(prior.id, ack);
    closing.delete(prior.id);
    yield* fs.remove(claimPath(prior.id)).pipe(Effect.ignore);
  });
  const trackClaim = Effect.fn("TestSimulators.trackClaim")(function* (
    id: string,
    owner: ThreadId,
    daemon: SimulatorDaemon,
  ) {
    const prior = yield* outstanding(id);
    const next = { id, owner, daemon };
    if (prior && !prior.acknowledged && !NodeUtil.isDeepStrictEqual(prior, next))
      return yield* unavailable("The previous simulator session still needs to close.");
    yield* writeClaim(id, next);
  });
  // Keep an inconclusive detach protected until a verified retry. Never recreate release authority.
  const uncertain = new Map<string, { before: Allocation; held: Allocation }>();
  const readDisk = () => fs.readFileString(file).pipe(Effect.flatMap(decodeRegistry));
  const read = Effect.gen(function* () {
    // Once initialized, a missing file means lost ownership information, not an empty pool.
    if (!uncertain.size && !(yield* fs.exists(directory))) return [];
    const disk = yield* readDisk();
    const entries = [...disk.entries];
    for (const { before, held } of uncertain.values()) {
      const index = entries.findIndex((row) => row.reservation === held.reservation);
      if (index < 0) entries.push(held);
      else if (NodeUtil.isDeepStrictEqual(entries[index], before)) entries[index] = held;
      else if (!NodeUtil.isDeepStrictEqual(entries[index], held))
        return yield* registryError("Unconfirmed Keep conflicts with the saved assignment.");
    }
    if (
      new Set(entries.map((entry) => reservationId(entry).toLowerCase())).size !== entries.length ||
      new Set(
        entries.map((entry) =>
          JSON.stringify([entry.projectId, entry.threadId, entry.runtime, entry.deviceType]),
        ),
      ).size !== entries.length ||
      new Set(entries.map((entry) => entry.reservation.toLowerCase())).size !== entries.length
    )
      return yield* registryError("duplicate simulator identity");
    return entries;
  }).pipe(Effect.mapError(registryError));
  const simulatorRoot = Effect.fn("TestSimulators.simulatorRoot")(
    function* (dataPath: string, id: string) {
      if (!dataPath.endsWith(`/${id}/data`)) return;
      const root = path.dirname(dataPath);
      if ((yield* fs.realPath(root)) !== root) return;
      const stat = yield* fs.stat(root);
      if (
        stat.type !== "Directory" ||
        Option.isNone(stat.ino) ||
        Option.isNone(stat.birthtime) ||
        Option.isNone(stat.mtime)
      )
        return;
      const identity = [root, stat.dev, stat.ino.value, +stat.birthtime.value].join(":");
      return { root, identity, mtime: +stat.mtime.value };
    },
    Effect.orElseSucceed(() => undefined),
  );

  // The shell excludes deleted threads. A failed or absent projection cannot prove a move or deletion.
  const orphaned = (entry: Allocation) =>
    store.findThread(entry.threadId).pipe(
      Effect.map(
        (thread) =>
          !!thread &&
          thread.id === entry.threadId &&
          (thread.deletedAt != null || thread.projectId !== entry.projectId),
      ),
      Effect.orElseSucceed(() => false),
    );

  const protectedDevices = Effect.fn("TestSimulators.protectedDevices")(function* (
    devices: ReadonlyArray<Pick<DeviceSummary, "id" | "name">>,
    dataPaths?: ReadonlyMap<string, string>,
  ) {
    const result = new Map<string, "temporary" | "orphaned" | { reservation?: string }>();
    const registry = yield* Effect.option(read);
    if (Option.isNone(registry)) {
      const markers = yield* fs.readDirectory(directory).pipe(Effect.option);
      for (const { id, name } of devices) {
        if (
          Option.isNone(markers) ||
          markers.value.includes(id) ||
          (/^CCode Test \S+ \S+$/.test(name) && isUdid(name.split(" ").at(-1)))
        )
          result.set(id, {});
      }
      return result;
    }
    for (const { id, name } of devices) {
      const entry = registry.value.find((item) =>
        item.copy ? item.copy.id === id : simulatorName(item) === name,
      );
      if (!entry) continue;
      const dataPath = dataPaths?.get(id);
      const confirmed =
        entry.copy &&
        dataPath &&
        simulatorName(entry) === name &&
        (yield* simulatorRoot(dataPath, id))?.identity === entry.copy.identity &&
        (yield* fs
          .readFileString(path.join(directory, id))
          .pipe(Effect.orElseSucceed(() => ""))) === entry.reservation;
      if (!confirmed) result.set(id, { reservation: reservationId(entry) });
      else result.set(id, (yield* orphaned(entry)) ? "orphaned" : "temporary");
    }
    return result;
  });
  const save = Effect.fn("TestSimulators.save")(function* (entries: readonly Allocation[]) {
    const json = yield* encodeRegistry({ version: 1, entries });
    yield* writeFileStringAtomically({ filePath: file, contents: json }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    // The atomic writer only logs a failed parent sync, and cleanup permission depends on it.
    yield* syncRegistry;
  }, Effect.mapError(registryError));

  const hasReceipt = (id: string, release: typeof Release.Type) =>
    release.receipt
      ? fs.readFileString(receiptPath(id)).pipe(
          Effect.map((value) => value === release.receipt),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);

  const hasCopy = (id: string) =>
    read.pipe(
      Effect.map((entries) => entries.some((entry) => entry.copy?.id === id)),
      Effect.catch(() =>
        protectedDevices([{ id, name: "" }]).pipe(Effect.map((rows) => rows.has(id))),
      ),
    );

  // The tab can disappear or be replaced after a visible rename but before directory
  // sync. Record the assignment before detach so those routes also require confirmation.
  const detachPath = (id: string) => path.join(directory, id + ".detaching");
  const pendingDetach = (id: string) =>
    isUdid(id)
      ? fs.exists(detachPath(id)).pipe(Effect.mapError(registryError))
      : Effect.succeed(false);

  // A scan can overlap registry updates for other devices, or Keep for this one.
  const changeRelease = Effect.fn("TestSimulators.changeRelease")(function* (
    expected: Allocation,
    release: typeof Release.Type | null,
  ) {
    const entries = yield* read;
    const entry = entries.find((row) => row.reservation === expected.reservation);
    if (
      !entry?.copy ||
      !NodeUtil.isDeepStrictEqual(entry, expected) ||
      (yield* pendingDetach(entry.copy.id))
    )
      return yield* unavailable(
        "The simulator reservation changed. Retry with the current device.",
      );
    const copy = { ...entry.copy, release };
    yield* save(entries.map((item) => (item === entry ? { ...item, copy } : item)));
    return { ...entry, copy };
  }, lock.withPermit);

  const owner = Effect.fn("TestSimulators.owner")(function* (threadId: ThreadId) {
    const shell = yield* store.getThreadShell(threadId).pipe(Effect.mapError(registryError));
    if (!shell || shell.id !== threadId || shell.deletedAt !== null)
      return yield* unavailable("The test simulator's owner could not be verified.");
    return shell;
  });
  const inspect = Effect.fn("TestSimulators.inspect")(
    function* (run: DeviceHostReady["run"], entry: Allocation, id: string) {
      if (entry.copy && (yield* fs.readFileString(path.join(directory, id))) !== entry.reservation)
        return;
      const device = (yield* listIosSimulators(run, true))?.find((item) => item.udid === id);
      if (
        !device?.dataPath ||
        device.name !== simulatorName(entry) ||
        device.runtime !== entry.runtime ||
        device.deviceTypeIdentifier !== entry.deviceType
      )
        return;
      const directoryInfo = yield* simulatorRoot(device.dataPath, id);
      if (!directoryInfo) return;
      const { root, identity, mtime } = directoryInfo;
      const plist = path.join(root, "device.plist");
      if ((yield* fs.realPath(plist)) !== plist) return;
      const metadata = yield* fs.stat(plist);
      if (metadata.type !== "File" || Option.isNone(metadata.ino) || Option.isNone(metadata.mtime))
        return;
      const boot =
        device.bootedAt && Number.isFinite(Date.parse(device.bootedAt))
          ? device.bootedAt
          : undefined;
      if (device.bootedAt != null && !boot) return;
      const changes = [metadata.ino.value, metadata.size, +metadata.mtime.value, mtime];
      // A newly created device can lack its data directory until its first boot.
      if (entry.copy && boot) {
        if ((yield* fs.realPath(device.dataPath)) !== device.dataPath) return;
        const data = yield* fs.stat(device.dataPath);
        if (data.type !== "Directory" || Option.isNone(data.ino) || Option.isNone(data.mtime))
          return;
        changes.push(data.ino.value, +data.mtime.value);
      }
      const stamp = changes.join(":");
      return { state: device.state, identity, root, boot, stamp };
    },
    Effect.orElseSucceed(() => undefined),
  );

  const reserve = (id: string, threadId: ThreadId, expiresAt: number) =>
    lock
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const entries = yield* read;
          const entry = entries.find((row) => row.copy?.id === id);
          if (
            !entry?.copy ||
            entry.copy.userHeld ||
            entry.threadId !== threadId ||
            (yield* pendingDetach(id)) ||
            (yield* owner(threadId)).projectId !== entry.projectId
          )
            return false;
          // Like VM holds, an early lease release can delay retirement until the original deadline.
          yield* save(
            entries.map((item) =>
              item === entry
                ? { ...entry, reservedUntil: Math.max(expiresAt, entry.reservedUntil ?? 0) }
                : item,
            ),
          );
          return true;
        }),
      )
      .pipe(
        Effect.map(Option.getOrElse(() => false)),
        Effect.orElseSucceed(() => false),
      );

  const allocate = Effect.fn("TestSimulators.allocate")(function* (
    run: DeviceHostReady["run"],
    threadId: ThreadId,
    reference: string,
    mode: "reuse" | "fresh",
  ) {
    const { projectId } = yield* owner(threadId);
    const before = yield* listIosSimulators(run, true);
    const source = before?.find((device) => device.udid === reference);
    if (!before || !source?.deviceTypeIdentifier || !validType.test(source.deviceTypeIdentifier))
      return yield* unavailable(
        "Select an available local iOS simulator with a known device type and runtime.",
      );
    const entries = yield* read;
    const match = entries.find((entry) => entry.copy?.id === reference);
    if (match && (match.threadId !== threadId || match.projectId !== projectId))
      return yield* unavailable("This test simulator belongs to another thread or project.");
    const existing = entries.find(
      (entry) =>
        entry.threadId === threadId &&
        entry.projectId === projectId &&
        entry.runtime === source.runtime &&
        entry.deviceType === source.deviceTypeIdentifier,
    );
    if (existing) {
      if (!existing.copy || !before.some((device) => device.udid === existing.copy?.id))
        return yield* unavailable(
          `The reserved simulator is missing or unconfirmed. Check for ${simulatorName(existing)}. Only if the user wants to preserve any copy and clear the reservation, use device_close with hostId local, deviceId ${reservationId(existing)} and keep true.`,
        );
      if (yield* pendingDetach(existing.copy.id))
        return yield* unavailable("Keep is unconfirmed. Leave this simulator unchanged.");
      if (mode === "fresh")
        return yield* unavailable(
          `This thread already has test simulator ${existing.copy.id}. If its current state is suitable, repeat the request with testSimulator set to "reuse". If you need a clean start, report the conflict.`,
        );
      return existing.copy.id;
    }
    if (
      entries.filter(
        (entry) => entry.copy || before.some((device) => simulatorName(entry) === device.name),
      ).length >= 4
    )
      return yield* unavailable(
        "No compatible simulator is assigned to this thread. All four temporary slots are reserved. Stopped copies still count, even without active sessions. Stop and report the limit. Leave other copies alone. Released copies free up after staying stopped and unchanged for 24 hours. Copies the user opened or stopped, or that changed after release, never free up by waiting. Advise waiting, or asking the user to have a copy's own thread keep it.",
      );
    const nonce = yield* random.uuidV4().pipe(Effect.mapError(registryError));
    const entry = {
      threadId,
      projectId,
      reservation: nonce,
      runtime: source.runtime,
      deviceType: source.deviceTypeIdentifier,
      copy: null,
    };
    yield* save([...entries, entry]);
    const result = yield* run("xcrun", [
      "simctl",
      "create",
      simulatorName(entry),
      entry.deviceType,
      entry.runtime,
    ]);
    const id = result.stdout.trim();
    if (result.code !== 0 || !isUdid(id) || before.some((device) => device.udid === id))
      return yield* unavailable(
        `Creation of ${simulatorName(entry)} was not confirmed. Check the inventory. Reservation ${reservationId(entry)} was retained.`,
      );
    const created = yield* inspect(run, entry, id);
    if (created?.state !== "Shutdown" || created.boot)
      return yield* unavailable(
        "The new simulator's identity could not be verified. It will not be deleted.",
      );
    // Separately identify protected IDs if the registry later becomes unreadable.
    yield* fs
      .writeFileString(path.join(directory, id), nonce, { flag: "wx" })
      .pipe(Effect.mapError(registryError));
    yield* save([
      ...entries,
      { ...entry, copy: { id, identity: created.identity, release: null } },
    ]);
    if (mode === "fresh") firstUse.add(nonce);
    return id;
  }, lock.withPermit);

  const detachNonce = Effect.fn("TestSimulators.detachNonce")(function* (id: string) {
    const nonce = yield* fs.readFileString(detachPath(id));
    if (!isUdid(nonce) || (yield* fs.readFileString(path.join(directory, id))) !== nonce)
      return yield* registryError("The simulator assignment changed during Keep.");
    return nonce;
  }, Effect.mapError(registryError));

  const holdForUser = Effect.fn("TestSimulators.holdForUser")(function* (
    run: DeviceHostReady["run"],
    id: string,
    expectedOwner?: ThreadId,
  ) {
    const entries = yield* read;
    const entry = entries.find((item) => item.copy?.id === id);
    if (!entry?.copy || (expectedOwner && expectedOwner !== entry.threadId))
      return yield* unavailable("The test simulator no longer matches this session.");
    const current = yield* inspect(run, entry, id);
    if (!current || current.identity !== entry.copy.identity)
      return yield* unavailable("The test simulator changed. Check its identity.");
    // Persist the takeover before opening or stopping anything, even if the host action fails.
    // A protective overlay suppresses retirement but is never evidence of a disk write.
    const pending = uncertain.get(entry.reservation);
    if (yield* pendingDetach(id)) {
      // Keep can stop after saving its intent but before removing the held assignment.
      // The overlay alone cannot prove custody. Preserve the marker and any old receipt.
      yield* syncRegistry;
      const disk = yield* readDisk().pipe(Effect.mapError(registryError));
      const matches = disk.entries.filter(
        (row) =>
          row.reservation.toLowerCase() === entry.reservation.toLowerCase() ||
          row.copy?.id.toLowerCase() === id.toLowerCase(),
      );
      if (
        !entry.copy.userHeld ||
        entry.copy.release !== null ||
        matches.length !== 1 ||
        !NodeUtil.isDeepStrictEqual(matches[0], entry) ||
        (yield* detachNonce(id)) !== entry.reservation
      )
        return yield* unavailable(
          "Could not verify the held simulator. Retry Keep before taking control.",
        );
      yield* fs.remove(detachPath(id)).pipe(Effect.mapError(registryError));
      uncertain.delete(entry.reservation);
    } else if (pending || !entry.copy.userHeld || entry.copy.release) {
      const held = { ...entry, copy: { ...entry.copy, userHeld: true as const, release: null } };
      uncertain.set(entry.reservation, pending ?? { before: entry, held });
      const confirmed = entries.map((row) => (row === entry ? held : row));
      yield* save(confirmed);
      if (pending || entry.copy.release) {
        const expected = yield* encodeRegistry({ version: 1, entries: confirmed }).pipe(
          Effect.mapError(registryError),
        );
        if ((yield* fs.readFileString(file).pipe(Effect.mapError(registryError))) !== expected)
          return yield* unavailable(
            "The simulator hold could not be verified. Retry before taking control.",
          );
      }
      yield* syncRegistry;
      uncertain.delete(entry.reservation);
    } else {
      // A prior process may have seen the rename and failed to sync the directory.
      yield* syncRegistry;
    }
    firstUse.delete(entry.reservation);
    boots.delete(id);
    return entry.threadId;
  }, lock.withPermit);

  const claim = Effect.fn("TestSimulators.claim")(function* (
    run: DeviceHostReady["run"],
    threadId: ThreadId,
    device: DeviceSummary,
    mode: "reuse" | "fresh" | undefined,
    agent: boolean,
    takeControl: (id: string) => Effect.Effect<void, DeviceError>,
    beforeAgentClaim: () => Effect.Effect<void, DeviceError>,
  ) {
    const id = device.id;
    if (!mode && !(yield* protectedDevices([device])).has(id)) return false;
    const entries = yield* read;
    const entry = entries.find((item) => item.copy?.id === id);
    if (!entry?.copy) {
      return yield* unavailable("The test simulator reservation has not been confirmed.");
    }
    if (entry.threadId !== threadId || (yield* owner(threadId)).projectId !== entry.projectId)
      return yield* unavailable("This test simulator belongs to another thread or project.");
    if (!agent) {
      yield* takeControl(id);
      return true;
    }
    if (entry.copy.userHeld || (yield* pendingDetach(id)))
      return yield* unavailable("This simulator is under user control. Leave it unchanged.");
    yield* beforeAgentClaim();
    // All claims take the exact copy lock. Any intervening use consumes a pending fresh handoff.
    const unused = firstUse.delete(entry.reservation);
    const current = yield* inspect(run, entry, id);
    if (mode === "fresh" && (!unused || current?.boot || device.booted || entry.copy.release))
      return yield* unavailable(
        "The new simulator was already claimed. A fresh start is unavailable.",
      );
    if (
      current?.identity !== entry.copy.identity ||
      current.boot !== entry.copy.agentBoot ||
      (device.booted
        ? current.state !== "Booted" || !current.boot || boots.get(id) !== current.boot
        : current.state !== "Shutdown") ||
      (entry.copy.release &&
        (!current.boot ||
          entry.copy.release.fingerprint !== (yield* fingerprint(current.root, current.boot))))
    )
      return yield* unavailable(
        "The test simulator changed or is in use. Check its state before continuing.",
      );
    if (entry.copy.release) {
      const latest = yield* inspect(run, entry, id);
      if (
        latest?.state !== "Shutdown" ||
        latest.identity !== current.identity ||
        latest.stamp !== current.stamp ||
        latest.boot !== current.boot
      )
        return yield* unavailable("The simulator changed while checking its contents.");
      yield* changeRelease(entry, null);
    }
    return true;
  });

  const recordBoot = Effect.fn("TestSimulators.recordBoot")(function* (
    run: DeviceHostReady["run"],
    id: string,
  ) {
    boots.delete(id);
    const entries = yield* read;
    const entry = entries.find((item) => item.copy?.id === id);
    if (!entry?.copy || entry.copy.userHeld) return;
    const current = yield* inspect(run, entry, id);
    if (current?.state === "Booted" && current.identity === entry.copy.identity && current.boot) {
      const copy = { ...entry.copy, agentBoot: current.boot };
      yield* save(entries.map((row) => (row === entry ? { ...entry, copy } : row)));
      boots.set(id, current.boot);
    }
  }, lock.withPermit);

  // Rename precedes parent sync. Only the complete encoded postimage proves visibility.
  const saveKeep = Effect.fn("TestSimulators.saveKeep")(function* (entries: readonly Allocation[]) {
    const result = yield* Effect.result(save(entries));
    if (result._tag === "Success") return "synced" as const;
    const expected = yield* encodeRegistry({ version: 1, entries }).pipe(
      Effect.mapError(registryError),
    );
    const actual = yield* fs.readFileString(file).pipe(Effect.option);
    return Option.isSome(actual) && actual.value === expected
      ? ("visible" as const)
      : ("unknown" as const);
  });

  const finishDetach = Effect.fn("TestSimulators.finishDetach")(function* (id: string) {
    yield* fs.remove(detachPath(id));
    yield* fs.remove(path.join(directory, id)).pipe(Effect.ignore);
    yield* fs.remove(receiptPath(id)).pipe(Effect.ignore);
  }, Effect.mapError(registryError));

  const detach = Effect.fn("TestSimulators.detach")(function* (
    entries: readonly Allocation[],
    entry: Allocation,
    revoke: (id: string, owner: ThreadId) => Effect.Effect<void, DeviceError>,
  ) {
    if (
      entry.copy &&
      (yield* pendingDetach(entry.copy.id)) &&
      (yield* detachNonce(entry.copy.id)) !== entry.reservation
    )
      return yield* registryError("The simulator assignment changed during Keep.");
    const remaining = entries.filter((item) => item !== entry);
    const held = entry.copy
      ? { ...entry, copy: { ...entry.copy, userHeld: true as const, release: null } }
      : entry;
    // Cancel any prior release before detaching. An uncertain first write must not restore it.
    const previous = uncertain.get(entry.reservation);
    const hold =
      previous || !NodeUtil.isDeepStrictEqual(held, entry)
        ? yield* saveKeep([...remaining, held])
        : (yield* Effect.isSuccess(syncRegistry))
          ? "synced"
          : "visible";
    if (hold !== "synced") uncertain.set(entry.reservation, previous ?? { before: entry, held });
    firstUse.delete(entry.reservation);
    if (entry.copy) {
      boots.delete(entry.copy.id);
      yield* revoke(entry.copy.id, entry.threadId).pipe(
        Effect.mapError((cause) =>
          hold === "synced"
            ? cause
            : unavailable(
                "Keep could not confirm the hold on disk or revoke the prior session. Retry Keep before restarting.",
                cause,
              ),
        ),
      );
    }
    if (hold !== "synced")
      return yield* unavailable(
        "Keep could not confirm the hold on disk. Retry Keep before restarting.",
      );
    if (entry.copy) {
      yield* writeFileStringAtomically({
        filePath: detachPath(entry.copy.id),
        contents: entry.reservation,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(registryError),
      );
      yield* syncRegistry;
    }
    const saved = yield* saveKeep(remaining);
    if (saved === "unknown") {
      uncertain.set(entry.reservation, { before: held, held });
      return yield* unavailable(
        "Keep was not confirmed. The assignment remains protected. Retry Keep.",
      );
    }
    uncertain.delete(entry.reservation);
    if (entry.copy && saved === "synced")
      return yield* Effect.isSuccess(finishDetach(entry.copy.id));
    return saved === "synced";
  });

  const keep = Effect.fn("TestSimulators.keep")(function* (
    threadId: ThreadId,
    id: string,
    revoke: (id: string, owner: ThreadId) => Effect.Effect<void, DeviceError>,
  ) {
    const entries = yield* read;
    const entry = entries.find((item) => reservationId(item) === id);
    if (
      !entry ||
      entry.threadId !== threadId ||
      (yield* owner(threadId)).projectId !== entry.projectId
    )
      return yield* unavailable("This thread does not own that test simulator reservation.");
    return yield* detach(entries, entry, revoke);
  }, lock.withPermit);

  const syncDetach = Effect.fn("TestSimulators.syncDetach")(function* (id: string) {
    const entries = yield* read;
    if (entries.some((entry) => reservationId(entry).toLowerCase() === id.toLowerCase()))
      return yield* unavailable("The assignment changed. Check ownership before retrying Keep.");
    if (yield* pendingDetach(id)) {
      const nonce = yield* detachNonce(id);
      if (entries.some((entry) => entry.reservation.toLowerCase() === nonce.toLowerCase()))
        return yield* registryError("The simulator reservation is still assigned.");
      yield* syncRegistry;
      yield* finishDetach(id);
    } else yield* syncRegistry;
  }, lock.withPermit);

  const retainOrphan = Effect.fn("TestSimulators.retainOrphan")(function* (
    run: DeviceHostReady["run"],
    id: string,
    revoke: (id: string, owner: ThreadId) => Effect.Effect<void, DeviceError>,
  ) {
    const entries = yield* read;
    const entry = entries.find((item) => item.copy?.id === id);
    if (!entry?.copy || (entry.reservedUntil ?? 0) > (yield* Clock.currentTimeMillis))
      return yield* unavailable("No unreserved test simulator matches this ID.");
    const current = yield* inspect(run, entry, id);
    if (
      current?.state !== "Shutdown" ||
      current.identity !== entry.copy.identity ||
      !(yield* orphaned(entry))
    )
      return yield* unavailable(
        "Could not confirm a stopped simulator without its original owner.",
      );
    return yield* detach(entries, entry, revoke);
  }, lock.withPermit);

  // Only the maintenance catalog can offer these IDs. An interrupted allocation has no
  // trusted device ID, and a completed host deletion may have left no device row at all.
  const orphanReservations = Effect.fn("TestSimulators.orphanReservations")(function* (
    inventory: IosInventory,
    catalog: IosSimulatorCatalog,
    forget: string | undefined,
    busy: ReadonlySet<string>,
  ) {
    const entries = yield* read;
    const now = yield* Clock.currentTimeMillis;
    const devices = Object.values(inventory.devices).flat();
    const available = new Map<string, string[]>();
    for (const entry of entries) {
      if (
        (forget && entry.reservation !== forget) ||
        (entry.reservedUntil ?? 0) > now ||
        !catalog.some((runtime) => runtime.id === entry.runtime)
      )
        continue;
      if (entry.copy) {
        const id = entry.copy.id;
        if (
          !entry.copy.release?.suspended ||
          busy.has(id) ||
          devices.some((device) => device.udid.toLowerCase() === id.toLowerCase())
        )
          continue;
      } else {
        const matches = devices.filter((device) => device.name === simulatorName(entry));
        // Names can veto a detach but never establish ownership or authorize device actions.
        if (
          devices.some((device) => !device.name) ||
          matches.length > 1 ||
          matches.some(
            (device) => !device.isAvailable || device.state !== "Shutdown" || busy.has(device.udid),
          )
        )
          continue;
      }
      if (!(yield* orphaned(entry))) continue;
      if (forget) {
        // Forget precisely this record. Do not issue a device command or touch device files.
        yield* save(entries.filter((other) => other !== entry));
        firstUse.delete(entry.reservation);
        uncertain.delete(entry.reservation);
        return [];
      }
      const ids = available.get(entry.runtime) ?? [];
      ids.push(entry.reservation);
      available.set(entry.runtime, ids);
    }
    if (forget)
      return yield* unavailable(
        "The orphaned reservation could not be verified. Refresh the catalog.",
      );
    return catalog.map((runtime) => {
      const ids = available.get(runtime.id);
      return ids ? { ...runtime, orphanedReservations: ids } : runtime;
    });
  }, lock.withPermit);

  const generation = (shell: OrchestrationV2ThreadShell) =>
    JSON.stringify([shell.activeRunId, shell.latestRunId, shell.activityRunStatus, shell.status]);

  const canRelease = Effect.fn("TestSimulators.canRelease")(function* (
    run: DeviceHostReady["run"],
    session: DeviceSession,
    settled: boolean,
  ) {
    const entry = (yield* read).find((item) => item.copy?.id === session.deviceId);
    if (
      !entry?.copy ||
      entry.copy.userHeld ||
      entry.threadId !== session.threadId ||
      entry.copy.release
    )
      return false;
    const shell = yield* owner(session.threadId);
    if (
      protectedOwner(shell, entry) ||
      (settled && (working(shell) || shell.settledOverride !== "settled"))
    )
      return false;
    if (!(yield* unpaired(run, entry.copy.id))) return false;
    const current = yield* inspect(run, entry, entry.copy.id);
    const latest = yield* owner(session.threadId);
    return (
      generation(latest) === generation(shell) &&
      !protectedOwner(latest, entry) &&
      (!settled || latest.settledOverride === "settled") &&
      current?.state === "Booted" &&
      current.identity === entry.copy.identity &&
      !!current.boot &&
      current.boot === boots.get(entry.copy.id) &&
      generation(shell)
    );
  }, lock.withPermit);

  const release = Effect.fn("TestSimulators.release")(function* (
    run: DeviceHostReady["run"],
    session: DeviceSession,
    settled: boolean,
    expectedRun: string,
    commit: Commit,
  ) {
    const stopping = (yield* read).find((item) => item.copy?.id === session.deviceId);
    const stopped = stopping && (yield* inspect(run, stopping, session.deviceId));
    // This wait grants nothing. Every check below still starts afterwards and must pass.
    if (stopped?.state !== "Shutdown" || !(yield* settle(stopped.root))) return false;
    // Use the filesystem clock before inspection. A late write to an unvisited
    // file could otherwise appear in both passes with identical metadata.
    const marker = yield* fs.makeTempDirectoryScoped({ directory, prefix: "release-" });
    const cutoff = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(marker, { bigint: true }),
      catch: registryError,
    });
    const entries = yield* read;
    const entry = entries.find((item) => item.copy?.id === session.deviceId);
    if (
      !entry?.copy ||
      entry.copy.userHeld ||
      entry.threadId !== session.threadId ||
      entry.copy.release
    )
      return false;
    const before = yield* owner(session.threadId);
    if (
      generation(before) !== expectedRun ||
      protectedOwner(before, entry) ||
      (settled && (working(before) || before.settledOverride !== "settled"))
    )
      return false;
    const current = yield* inspect(run, entry, entry.copy.id);
    if (
      current?.state !== "Shutdown" ||
      current.identity !== entry.copy.identity ||
      !current.boot ||
      boots.get(entry.copy.id) !== current.boot ||
      !(yield* unpaired(run, entry.copy.id))
    )
      return false;
    // macOS can deliver the last shutdown write to a newly opened watch. Establish
    // a baseline first, then require the same tree and an uninterrupted watch.
    const deadline = performance.now() + 5_000;
    const digest = yield* fingerprint(current.root, current.boot, 50_000, deadline, cutoff.ctimeNs);
    if (!digest) return false;
    const tree = yield* observe(current.root);
    if (!tree || !(yield* unpaired(run, entry.copy.id))) return false;
    if (
      tree.changed() ||
      (yield* fingerprint(current.root, current.boot, 50_000, deadline, cutoff.ctimeNs)) !== digest
    )
      return false;
    const latest = yield* inspect(run, entry, entry.copy.id);
    const shell = yield* owner(session.threadId);
    if (
      latest?.state !== "Shutdown" ||
      latest.identity !== current.identity ||
      latest.stamp !== current.stamp ||
      latest.boot !== current.boot ||
      generation(shell) !== expectedRun ||
      protectedOwner(shell, entry) ||
      (settled && (working(shell) || shell.settledOverride !== "settled"))
    )
      return false;
    const receipt = yield* random.uuidV4().pipe(Effect.mapError(registryError));
    const pending = path.join(marker, "receipt");
    yield* fs.writeFileString(pending, receipt).pipe(Effect.mapError(registryError));
    const release = {
      at: yield* Clock.currentTimeMillis,
      fingerprint: digest,
      boot: current.boot,
      receipt,
    };
    return yield* commit(
      Effect.gen(function* () {
        if (tree.changed() || performance.now() >= deadline) return false;
        const staged = yield* changeRelease(entry, { ...release, suspended: true });
        if (tree.changed() || performance.now() >= deadline) return false;
        const prepared = yield* changeRelease(staged, release);
        // Neither registry rename grants permission. Only the matching receipt does, after both
        // saves and directory syncs have succeeded. A lost receipt always protects the copy.
        return yield* lock.withPermit(
          Effect.gen(function* () {
            const persisted = (yield* read).find((row) => row.reservation === entry.reservation);
            const finalOwner = yield* owner(session.threadId);
            if (
              !NodeUtil.isDeepStrictEqual(persisted, prepared) ||
              generation(finalOwner) !== expectedRun ||
              protectedOwner(finalOwner, entry) ||
              (settled && finalOwner.settledOverride !== "settled") ||
              tree.changed() ||
              performance.now() >= deadline
            )
              return false;
            const id = session.deviceId;
            const committed = yield* fs.rename(pending, receiptPath(id)).pipe(
              Effect.as(true),
              Effect.catch(() => hasReceipt(id, release)),
              Effect.uninterruptible,
            );
            if (committed) boots.delete(id);
            return committed;
          }),
        );
      }),
    );
  }, Effect.scoped);

  const expired = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return (yield* read).flatMap(({ copy }) =>
      copy?.release && now - copy.release.at >= graceMs ? [copy.id] : [],
    );
  }).pipe(lock.withPermit);

  const checkRetirement = Effect.fn("TestSimulators.checkRetirement")(function* (
    run: DeviceHostReady["run"],
    id: string,
    commit: Commit,
  ) {
    const entry = (yield* read).find((item) => item.copy?.id === id);
    if (
      !entry?.copy?.release ||
      entry.copy.userHeld ||
      (yield* pendingDetach(id)) ||
      (yield* outstanding(id)) ||
      !(yield* hasReceipt(id, entry.copy.release))
    )
      return;
    const now = yield* Clock.currentTimeMillis;
    if (now - entry.copy.release.at < graceMs || (entry.reservedUntil ?? 0) > now) return;
    const idle = (shell: OrchestrationV2ThreadShell) =>
      !protectedOwner(shell, entry) &&
      !working(shell) &&
      now - DateTime.toEpochMillis(shell.updatedAt) >= idleMs;
    if (!idle(yield* owner(entry.threadId)) || !(yield* unpaired(run, id))) return;
    const current = yield* inspect(run, entry, id);
    if (
      current?.state !== "Shutdown" ||
      current.identity !== entry.copy.identity ||
      current.boot !== entry.copy.release.boot
    )
      return;
    const copy = entry.copy;
    const proof = entry.copy.release;
    const tree = yield* observe(current.root);
    if (!tree) return;
    const deadline = performance.now() + 5_000;
    const scan = () => fingerprint(current.root, proof.boot, 50_000, deadline);
    if ((yield* scan()) !== proof.fingerprint) return;
    const latest = yield* inspect(run, entry, id);
    if (
      latest?.state !== "Shutdown" ||
      latest.identity !== current.identity ||
      latest.stamp !== current.stamp ||
      latest.boot !== current.boot
    )
      return;
    if (tree.changed() || !(yield* unpaired(run, id))) return;
    // Recheck writes made during the probes even if native change delivery lags.
    if (tree.changed() || (yield* scan()) !== proof.fingerprint) return;
    return yield* commit(
      lock.withPermit(
        Effect.gen(function* () {
          const entries = yield* read;
          const active = entries.find((row) => row.reservation === entry.reservation);
          const permitted = Effect.gen(function* () {
            return (
              (entry.reservedUntil ?? 0) <= (yield* Clock.currentTimeMillis) &&
              !(yield* outstanding(id)) &&
              (yield* hasReceipt(id, proof)) &&
              idle(yield* owner(entry.threadId)) &&
              !(yield* pendingDetach(id))
            );
          });
          if (!active || !NodeUtil.isDeepStrictEqual(active, entry) || !(yield* permitted))
            return false;
          // Record the attempt before deleting so an interrupted one can be recovered. It grants
          // nothing: a retry needs the same receipt and every check above again.
          const attempted = entries.map((row) =>
            row === active
              ? { ...active, copy: { ...copy, release: { ...proof, suspended: true as const } } }
              : row,
          );
          if (!proof.suspended) yield* save(attempted);
          const final = yield* inspect(run, entry, id);
          if (
            final?.state !== "Shutdown" ||
            final.identity !== current.identity ||
            final.stamp !== current.stamp ||
            final.boot !== current.boot ||
            // The owner can resume while the save and inspection run.
            !(yield* permitted) ||
            tree.changed() ||
            performance.now() >= deadline
          )
            return false;
          const result = yield* run("xcrun", ["simctl", "delete", id], { timeoutMs: 5_000 });
          if (result.code !== 0) return false;
          yield* save(entries.filter((item) => item !== active));
          yield* fs.remove(receiptPath(id)).pipe(Effect.ignore);
          yield* fs.remove(path.join(directory, id)).pipe(Effect.ignore);
          return true;
        }),
      ),
    );
  }, Effect.scoped);
  return {
    protectedDevices,
    pendingDetach,
    syncDetach,
    grant,
    activeGrant,
    outstanding,
    markClosing: (prior: SavedClaim) => {
      const pending = { ...prior, closing: true as const };
      return writeClaim(prior.id, pending).pipe(Effect.as(pending));
    },
    trackClaim,
    acknowledgeClaim,
    retainOrphan,
    orphanReservations,
    holdForUser,
    hasCopy,
    allocate,
    reserve,
    claim,
    recordBoot,
    keep,
    canRelease,
    release,
    expired,
    checkRetirement,
  };
});

export const make = makeWithObserver(watchTree);
