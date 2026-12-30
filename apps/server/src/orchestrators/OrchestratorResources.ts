import { makeBuildQueue } from "./BuildQueue.ts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as Devices from "../device/DeviceService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Vms from "../vm/VirtualMachineService.ts";
import { isAgentBusy } from "./OrchestratorStore.ts";
import {
  type DeviceError,
  type DeviceSession,
  type DeviceSummary,
  DeviceToolUnavailableError,
} from "@t3tools/contracts/device";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type OrchestratorResourceInput,
  type OrchestratorResourceLease,
  type OrchestratorResourceResult,
} from "@t3tools/contracts/orchestratorResources";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isVirtualMachineMissing } from "@t3tools/contracts/virtualMachine";

type Resource = Pick<OrchestratorResourceLease, "kind" | "hostId" | "target">;
type Owner = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "activeRunId" | "latestRunStopRequested"
>;
type Reservation = {
  lease: OrchestratorResourceLease;
  runId: Owner["activeRunId"];
  openedAs?: string;
  releasing?: boolean;
};
type Candidate = {
  resource: Resource;
  warm: boolean;
  holders: readonly ThreadId[];
  temporary?: DeviceSummary;
};

const LEASE_MS = 60 * 60_000;

const deviceResource = (kind: Resource["kind"]) => kind === "device" || kind === "vm";
const matches = (left: Resource, right: Resource) =>
  left.kind === right.kind && left.hostId === right.hostId && left.target === right.target;
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export class OrchestratorResources extends Context.Service<
  OrchestratorResources,
  {
    readonly update: (
      owner: Owner,
      input: OrchestratorResourceInput,
      deviceAccess: boolean,
    ) => Effect.Effect<
      OrchestratorResourceResult,
      OrchestratorMcpFailure | DeviceError,
      Devices.DeviceService | Vms.VirtualMachineService
    >;
    readonly openDevice: (
      threadId: ThreadId,
      target: DeviceSummary,
      workspaceRoot: string | undefined,
      testSimulator?: "reuse" | "fresh",
    ) => Effect.Effect<
      DeviceSession,
      DeviceError | DeviceToolUnavailableError,
      Devices.DeviceService
    >;
    readonly allowAgentShutdown: (session: DeviceSession) => Effect.Effect<boolean>;
    readonly withVirtualMachine: <A, E, R>(
      threadId: ThreadId,
      name: string,
      use: (leaseId: string | undefined) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | DeviceToolUnavailableError, R>;
  }
>()("t3/orchestrators/OrchestratorResources") {}

// Match only inventory the agent selected. In particular never substitute another phone.
const candidates = Effect.fn("OrchestratorResources.candidates")(function* (
  kind: Resource["kind"],
  { hostId, targets }: OrchestratorResourceInput,
): Effect.fn.Return<
  readonly Candidate[],
  OrchestratorMcpFailure,
  Devices.DeviceService | Vms.VirtualMachineService
> {
  if (kind !== "device" && hostId !== undefined)
    return yield* invalid("Only a device reservation takes a hostId.");
  if (!deviceResource(kind)) {
    if (targets !== undefined)
      return yield* invalid("The display is one slot across this environment. Omit targets.");
    return [{ resource: { kind }, warm: false, holders: [] }];
  }
  if (!targets?.length) return yield* invalid("Pass compatible targets from device_list.");
  if (kind === "device") {
    if (!hostId) return yield* invalid("A device needs its hostId from device_list.");
    const state = yield* (yield* Devices.DeviceService).state;
    if (state.hostStatus === "disabled" || !state.agentAccessEnabled) return [];
    return state.devices.flatMap((device) => {
      if (device.hostId !== hostId || device.stale) return [];
      const sessions = state.sessions.filter(
        (s) => s.hostId === hostId && (s.deviceId === device.id || s.openedAs === device.id),
      );
      if (
        !targets.includes(device.id) &&
        !sessions.some((s) => s.openedAs && targets.includes(s.openedAs))
      )
        return [];
      const holders = sessions.map((s) => s.threadId);
      for (const boot of state.bootingDevices ?? []) {
        if (boot.hostId === hostId && boot.id === device.id) holders.push(boot.threadId);
      }
      return [
        {
          resource: { kind, hostId, target: device.id },
          warm: device.booted,
          holders,
          ...(device.temporary ? { temporary: device } : {}),
        },
      ];
    });
  }
  const state = yield* (yield* Vms.VirtualMachineService).state;
  if (!state.enabled || !state.available) return [];
  return state.machines.flatMap(({ name, status }) => {
    if (
      !targets.includes(name) ||
      state.inventory?.some((vm) => vm.name === name && vm.template) ||
      isVirtualMachineMissing(state, name) ||
      state.operations.some((op) => op.name === name && op.status === "creating")
    )
      return [];
    return [
      {
        resource: { kind, target: name },
        warm: status === "running" || status === "ready",
        holders: state.sessions.filter((s) => s.name === name).map((s) => s.threadId),
      },
    ];
  });
});

const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const builds = yield* makeBuildQueue();
  const lock = yield* Semaphore.make(1);
  // As with the sessions they protect, reservations belong to this running environment.
  const reservations = new Map<string, Reservation>();
  const active = new Set<{ threadId: ThreadId; resource: Resource }>();
  const find = (resource: Resource) =>
    [...reservations.values()].find(
      ({ lease, openedAs }) =>
        matches(lease, resource) ||
        (openedAs !== undefined && matches({ ...lease, target: openedAs }, resource)),
    );

  const prune = Effect.fn("OrchestratorResources.prune")(function* (only?: Reservation) {
    const now = yield* Clock.currentTimeMillis;
    for (const [id, entry] of reservations) {
      if (entry.releasing || (only && entry !== only)) continue;
      const { lease, runId } = entry;
      if (Date.parse(lease.expiresAt) <= now) {
        reservations.delete(id);
        continue;
      }
      const idle = yield* threads.getThreadShell(lease.threadId).pipe(
        Effect.map(
          (shell) =>
            shell === null ||
            shell.activeRunId !== runId ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            shell.latestRunStopRequested === true ||
            !isAgentBusy(shell),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (idle) reservations.delete(id);
    }
    return now;
  });

  // Closing a remote session can wait for SSH. Keep its claim until success, without
  // holding up builds or other hosts.
  const release = (owner: Owner, input: OrchestratorResourceInput, deviceAccess: boolean) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const entry = input.leaseId ? reservations.get(input.leaseId) : undefined;
        if (
          !entry ||
          entry.lease.threadId !== owner.id ||
          entry.runId !== owner.activeRunId ||
          Date.parse(entry.lease.expiresAt) <= (yield* Clock.currentTimeMillis)
        )
          return yield* invalid("Pass a live leaseId held by this thread.");
        if (entry.releasing || [...active].some(({ resource }) => find(resource) === entry))
          return yield* invalid(
            "Finish the pending device operation before releasing its reservation.",
          );
        if (input.cleanup && deviceResource(entry.lease.kind) && !deviceAccess)
          return yield* invalid("Cleanup requires agent device access.");
        entry.releasing = true;
        return entry;
      }).pipe(lock.withPermits(1)),
      ({ lease }) =>
        Effect.gen(function* () {
          if (input.cleanup && lease.kind === "device" && lease.hostId && lease.target) {
            yield* (yield* Devices.DeviceService).close(
              { threadId: owner.id, hostId: lease.hostId, deviceId: lease.target },
              { expectedLeaseId: lease.leaseId, shutdownExclusiveAgentBoot: true },
            );
          } else if (input.cleanup && lease.kind === "vm" && lease.target) {
            yield* (yield* Vms.VirtualMachineService).close(
              { threadId: owner.id, name: lease.target },
              lease.leaseId,
            );
          }
          return { status: "released" as const };
        }),
      (entry, exit) =>
        Effect.sync(() => {
          if (Exit.isSuccess(exit)) reservations.delete(entry.lease.leaseId);
          else entry.releasing = false;
        }),
    );

  const reserveOrList = Effect.fn("OrchestratorResources.reserveOrList")(function* (
    owner: Owner,
    input: OrchestratorResourceInput,
    deviceAccess: boolean,
  ) {
    const { action, kind } = input;
    const now = yield* prune();
    if (action === "list")
      return {
        status: "listed" as const,
        leases: [...reservations.values()]
          .map(({ lease }) => lease)
          .filter(
            (lease) =>
              (kind === undefined || lease.kind === kind) &&
              (deviceAccess || !deviceResource(lease.kind)),
          ),
      };
    if (!kind) return yield* invalid("Choose the kind of resource to reserve.");
    if (deviceResource(kind) && !deviceAccess)
      return yield* invalid("Agent device access is required.");
    const options = yield* candidates(kind, input);
    if (!options.length)
      return yield* invalid("No matching target. Check device_list for available IDs.");
    const owners = new Set<ThreadId>();
    const rank = (candidate: Candidate) =>
      find(candidate.resource)?.lease.threadId === owner.id ? 2 : Number(candidate.warm);
    for (const { resource, holders, temporary } of options.toSorted((a, b) => rank(b) - rank(a))) {
      const existing = find(resource);
      const busy = holders.filter((holder) => holder !== owner.id);
      if (existing && (existing.releasing || existing.lease.threadId !== owner.id))
        busy.push(existing.lease.threadId);
      for (const operation of active)
        if (
          matches(operation.resource, resource) ||
          (existing && find(operation.resource) === existing)
        )
          busy.push(operation.threadId);
      if (busy.length > 0) {
        for (const holder of busy) owners.add(holder);
        continue;
      }
      if (
        resource.kind === "vm" &&
        resource.target &&
        !(yield* (yield* Vms.VirtualMachineService).reserve(
          resource.target,
          owner.id,
          now + LEASE_MS,
        ))
      )
        continue;
      if (
        temporary &&
        !(yield* (yield* Devices.DeviceService).reserveTestSimulator(
          temporary.id,
          owner.id,
          now + LEASE_MS,
        ))
      )
        continue;
      const lease = {
        ...(existing?.lease ?? {
          ...resource,
          leaseId: yield* randomUuidV4,
          threadId: owner.id,
          projectId: owner.projectId,
        }),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + LEASE_MS)),
      };
      reservations.set(lease.leaseId, { ...existing, lease, runId: owner.activeRunId });
      return { status: "reserved" as const, ...lease };
    }
    return { status: "busy" as const, owners: [...owners] };
  }, lock.withPermits(1));

  // A boot can take minutes. Mark the target in use while leaving other resources available.
  const withUse = <A, E, R>(
    threadId: ThreadId,
    resource: Resource,
    use: (reservation: Reservation | undefined) => Effect.Effect<A, E, R>,
  ) => {
    const operation = { threadId, resource };
    return Effect.acquireUseRelease(
      Effect.gen(function* () {
        const prior = find(resource);
        if (prior) yield* prune(prior);
        const entry = find(resource);
        if (entry && (entry.releasing || entry.lease.threadId !== threadId))
          return yield* new DeviceToolUnavailableError({
            reason:
              "Another thread has reserved this target. Choose a different target from device_list or wait for release.",
          });
        active.add(operation);
        return entry;
      }).pipe(lock.withPermits(1)),
      use,
      () => Effect.sync(() => active.delete(operation)),
    );
  };
  return OrchestratorResources.of({
    update: Effect.fn("OrchestratorResources.update")(function* (owner, input, deviceAccess) {
      if (owner.latestRunStopRequested && (input.action === "reserve" || input.cleanup))
        return yield* invalid("The user stopped this run. Do not reserve or clean up resources.");
      if (input.action === "release")
        return yield* input.leaseId?.startsWith("build-")
          ? builds({ owner, input })
          : release(owner, input, deviceAccess);
      if (input.kind === "build") {
        if (input.targets || input.hostId)
          return yield* invalid("A build reservation takes no targets or hostId.");
        return yield* builds({ owner, input });
      }
      if (input.action === "list" && !input.kind) {
        const result = yield* reserveOrList(owner, input, deviceAccess);
        const build = yield* builds({ owner, input });
        if (result.status === "listed" && build.status === "listed")
          return { ...build, leases: [...build.leases, ...result.leases] };
        return result;
      }
      return yield* reserveOrList(owner, input, deviceAccess);
    }),
    openDevice: Effect.fn("OrchestratorResources.openDevice")(
      function* (threadId, target, workspaceRoot, testSimulator) {
        const devices = yield* Devices.DeviceService;
        const { hostId, id, platform } = target;
        // A reference supplies only the model and runtime. Its lease must never follow a copy.
        const deviceId = testSimulator
          ? yield* withUse(threadId, { kind: "device", hostId, target: id }, () =>
              devices.allocateTestSimulator(
                { threadId, hostId, deviceId: id, platform },
                testSimulator,
              ),
            )
          : id;
        return yield* withUse(threadId, { kind: "device", hostId, target: deviceId }, (entry) =>
          devices
            .open(
              { threadId, hostId, deviceId, platform },
              {
                workspaceRoot,
                agentSession: true,
                agentLeaseId: entry?.lease.leaseId,
                ...(testSimulator ? { testSimulator } : {}),
              },
            )
            .pipe(
              Effect.tap((session) =>
                Effect.sync(() => {
                  // Android and cloud pools can assign a new device ID on boot.
                  if (!testSimulator && entry && entry.lease.target !== session.deviceId) {
                    entry.openedAs ??= deviceId;
                    entry.lease = { ...entry.lease, target: session.deviceId };
                  }
                }),
              ),
            ),
        );
      },
    ),
    allowAgentShutdown: Effect.fn("OrchestratorResources.allowAgentShutdown")(function* (session) {
      const { hostId, threadId, deviceId, openedAs } = session;
      const target: Resource = { kind: "device", hostId, target: deviceId };
      const alias = openedAs === undefined ? undefined : { ...target, target: openedAs };
      const held = find(target) ?? (alias && find(alias));
      if (held) {
        yield* prune(held);
        if (
          reservations.has(held.lease.leaseId) &&
          (held.releasing || held.lease.threadId !== threadId)
        )
          return false;
      }
      return ![...active].some(
        (operation) =>
          operation.threadId !== threadId &&
          (matches(operation.resource, target) || (alias && matches(operation.resource, alias))),
      );
    }, lock.withPermits(1)),
    withVirtualMachine: Effect.fn("OrchestratorResources.withVirtualMachine")(function* <A, E, R>(
      threadId: ThreadId,
      name: string,
      use: (leaseId: string | undefined) => Effect.Effect<A, E, R>,
    ) {
      return yield* withUse(threadId, { kind: "vm", target: name }, (entry) =>
        use(entry?.lease.leaseId),
      );
    }),
  });
});

export const layer = Layer.effect(OrchestratorResources, make);
