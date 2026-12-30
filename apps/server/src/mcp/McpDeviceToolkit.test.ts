// oxlint-disable-next-line effecttsgo/node-builtin-import -- the simulated full disk checks the reserve file inside a promise.
import * as NodeFS from "node:fs";
import * as FileSystem from "effect/FileSystem";
import {
  BuildDisk,
  BuildOpenFiles,
  QueueWrite,
  makeBuildQueue,
} from "../orchestrators/BuildQueue.ts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- stands in for Electron's unpatched fs.
import * as NodeFSP from "node:fs/promises";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorResourceResult } from "@t3tools/contracts/orchestratorResources";
import {
  DeviceHostUnavailableError,
  DeviceId,
  DeviceOperationError,
} from "@t3tools/contracts/device";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Resources from "../orchestrators/OrchestratorResources.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project:device-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const environmentId = EnvironmentId.make("environment-device-test");
const decodeResource = Schema.decodeUnknownSync(OrchestratorResourceResult);
const threadId = ThreadId.make("thread-device-test");
const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  owner = threadId,
) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId: owner,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const png = new Uint8Array(24);
new DataView(png.buffer).setUint32(0, 0x89504e47);
new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
new DataView(png.buffer).setUint32(12, 0x49484452);
new DataView(png.buffer).setUint32(16, 1206);
new DataView(png.buffer).setUint32(20, 2622);

const unused = Effect.die("not used");
const readiness = {
  hostId: "local",
  nodePath: process.execPath,
  hub: { origin: "http://hub.test" },
  devices: {
    list: unused,
    boot: () => unused,
    attach: () => unused,
    shutdown: () => unused,
    screenshot: () => unused,
  },
  run: () => unused,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: null,
};
const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  status: "running" | "completed",
) => {
  const runId = RunId.make(`run:${id}`);
  return Effect.gen(function* () {
    yield* projections.apply({
      id: EventId.make(`thread:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: EPOCH,
      payload: McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(id),
        projectId,
        title,
      }).thread,
    });
    yield* projections.apply({
      id: EventId.make(`run-${status}:${id}`),
      type: "run.updated",
      threadId: id,
      runId,
      occurredAt: EPOCH,
      payload: {
        id: runId,
        threadId: id,
        ordinal: 1,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: EPOCH,
        startedAt: EPOCH,
        completedAt: status === "completed" ? EPOCH : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  });
};

const seedIdleThreadWithBackground = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  pendingBackgroundTasks: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "command" | "background_task";
    readonly description?: string;
  }>,
) =>
  Effect.gen(function* () {
    yield* seedThread(projections, id, title, "completed");
    yield* projections.apply({
      id: EventId.make(`provider-thread:${id}`),
      type: "provider-thread.updated",
      threadId: id,
      driver: codexDriver,
      providerInstanceId: codexInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${id}`),
        driver: codexDriver,
        providerInstanceId: codexInstanceId,
        providerSessionId: null,
        appThreadId: id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks,
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

// Device tools also reach VMs; these tests run as a host that cannot run any.
const layerLinuxHost = Layer.succeed(HostProcess.Platform, "linux");

const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-device-toolkit-test-",
  name: "mcp-device-toolkit",
  environmentDescriptor: descriptorOf(environmentId, "Device Test"),
  settings: { enableAgentDeviceAccess: true },
});

const makeLayerDevices = (overrides: Partial<DeviceService.DeviceService["Service"]>) =>
  Layer.effect(
    DeviceService.DeviceService,
    Effect.map(DeviceService.DeviceService, (real) =>
      DeviceService.DeviceService.of({ ...real, ...overrides }),
    ),
  ).pipe(
    Layer.provide(
      DeviceService.layer.pipe(
        Layer.provide(NetService.layer),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
  );

const makeToolkitLayer = <SeedError = never>(
  deviceOverrides: Partial<DeviceService.DeviceService["Service"]>,
  seedExtraThreads: Effect.Effect<void, SeedError, ProjectionStore.ProjectionStoreV2> = Effect.void,
) => {
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedThread(projections, threadId, threadId, "running");
      yield* seedExtraThreads;
    }),
  );
  return McpHttpServer.layerDeviceToolkit.pipe(
    Layer.provide(layerLinuxHost),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSeed),
    Layer.provideMerge(makeLayerDevices(deviceOverrides)),
    Layer.provideMerge(layerSupport),
  );
};

const openSession = {
  threadId,
  hostId: "local",
  deviceId: DeviceId.make("UDID-1"),
  platform: "ios" as const,
  openedAt: "2026-09-08T00:00:00.000Z",
};
const defaultDeviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
  state: Effect.succeed(state),
  list: Effect.succeed(state),
  agentReadinessIfSupported: () => Effect.succeed(readiness),
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId,
      platform: input.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),
  sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
  agentClaims: () => Effect.succeed([]),
  locateSession: (input) =>
    Effect.succeed(
      input.threadId === threadId && input.deviceId === openSession.deviceId
        ? Option.some(openSession)
        : Option.none(),
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  // As for an Expo device, agent-device knows the device by a different id than T3.
  agentTarget: () =>
    Effect.succeed({
      agentDeviceId: "SIM-UDID",
      session: "thread-device",
      args: ["--config", "/host.json", "--session", "thread-device"],
    }),
  agentLauncher: ({ targetArgs }) =>
    Effect.succeedSome(`/state/device/targets/thread-device/${targetArgs.join("_")}/agent-device`),
};

const layerTest = makeToolkitLayer(defaultDeviceOverrides);

const layerResourceTest = (stopping: ReadonlySet<ThreadId>) =>
  Layer.mergeAll(McpHttpServer.layerDeviceToolkit, McpHttpServer.layerResourceToolkit).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerLinuxHost),
    Layer.provideMerge(
      Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: (id) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id),
                latestRunStopRequested: stopping.has(id),
                projectId: ProjectId.make(`project:${id}`),
              }),
          }),
        ),
      ),
    ),
    Layer.provideMerge(makeLayerDevices(defaultDeviceOverrides)),
    Layer.provideMerge(layerSupport),
  );

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual(["device_close", "device_list", "device_open", "device_screenshot"]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as {
        agentDevice: { command: string; targetArgs: ReadonlyArray<string>; session: string };
        quickStart: string;
      };
      // Callers that pass the target flags, like test-t3-mobile's pair-client.sh, keep working.
      expect(openedContent.agentDevice).toMatchObject({
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "SIM-UDID",
          "--config",
          "/host.json",
          "--session",
          "thread-device",
        ],
        session: "thread-device",
      });
      expect(openedContent.quickStart).toContain(
        `${openedContent.agentDevice.command} snapshot -i`,
      );
      // The launcher selects the device by agent-device's id for it, not T3's.
      expect(openedContent.agentDevice.command).toBe(
        "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
      );

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);

      const listed = yield* server
        .callTool({ name: "device_list", arguments: { hostId: "THIS MACHINE" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(listed.structuredContent).toMatchObject({
        hosts: [{ id: "local" }],
        devices: [device],
      });

      const unknownHost = yield* server
        .callTool({ name: "device_screenshot", arguments: { hostId: "oliverMac" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(unknownHost.isError).toBe(true);
      expect(unknownHost.content).toEqual([
        { type: "text", text: "No device host oliverMac. Known hosts: This machine (local)." },
      ]);

      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(callWith(["preview"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(denied.isError).toBe(true);
      // The agent can't see Settings, and a running session keeps the capabilities it started with,
      // so the error says where the user turns access on and when it applies.
      expect(denied.content).toEqual([
        {
          type: "text",
          text: "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "shares reservations across projects while keeping ownership and device permission local to the caller",
  () => {
    const stopping = new Set<ThreadId>();
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const other = ThreadId.make("other-project");
      const call = (
        id: ThreadId,
        args: Record<string, unknown>,
        devices = false,
        name = "t3_resource",
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              invocation(devices ? ["orchestration", "device"] : ["orchestration"], id),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const build = { action: "reserve", kind: "build" };
      const results = yield* Effect.all([call(threadId, build), call(other, build)], {
        concurrency: 2,
      });
      const leases = results.map((result) => decodeResource(result.structuredContent));
      const winner = leases.find((result) => result.status === "reserved")!;
      const loser = winner.threadId === other ? threadId : other;
      expect(leases).toContainEqual(expect.objectContaining({ status: "queued", position: 1 }));
      expect((yield* call(winner.threadId, build)).structuredContent).toMatchObject({
        leaseId: winner.leaseId,
      });
      const release = { action: "release", leaseId: winner.leaseId };
      expect((yield* call(loser, release)).isError).toBe(true);
      expect((yield* call(loser, build)).structuredContent).toMatchObject({ status: "queued" });
      yield* TestClock.adjust("61 minutes");
      expect((yield* call(loser, build)).structuredContent).toMatchObject({ status: "reserved" });
      expect((yield* call(winner.threadId, release)).isError).toBe(true);

      const reserve = {
        action: "reserve",
        kind: "device",
        hostId: device.hostId,
        targets: [device.id],
      };
      expect((yield* call(threadId, reserve)).isError).toBe(true);
      const held = decodeResource((yield* call(threadId, reserve, true)).structuredContent);
      if (held.status !== "reserved") throw new Error("expected device reservation");
      expect(
        (yield* call(other, { action: "list", kind: "device" })).structuredContent,
      ).toMatchObject({ leases: [] });
      expect((yield* call(other, { platform: "ios" }, true, "device_open")).isError).toBe(true);
      expect((yield* call(threadId, { platform: "ios" }, true, "device_open")).isError).toBe(false);
      const cleanup = { action: "release", leaseId: held.leaseId, cleanup: true };
      expect((yield* call(threadId, cleanup)).isError).toBe(true);
      expect((yield* call(other, cleanup, true)).isError).toBe(true);
      expect((yield* call(threadId, cleanup, true)).structuredContent).toEqual({
        status: "released",
      });
      expect((yield* call(other, { platform: "ios" }, true, "device_open")).isError).toBe(false);
      const display = { action: "reserve", kind: "display" };
      expect((yield* call(threadId, display)).structuredContent).toMatchObject({
        status: "reserved",
      });
      stopping.add(threadId);
      expect((yield* call(threadId, display)).isError).toBe(true);
      expect((yield* call(other, display)).structuredContent).toMatchObject({ status: "reserved" });
    }).pipe(
      Effect.provide(layerResourceTest(stopping)),
      Effect.provideService(BuildDisk, async () => 30),
    );
  },
);

it.effect("keeps the reference lease separate from a test simulator lease", () => {
  const copy = { ...device, id: "test-copy", temporary: true as const };
  const leases: Array<string | undefined> = [];
  const layerDevices = makeLayerDevices({
    state: Effect.succeed({ ...state, devices: [device, copy], sessions: [] }),
    allocateTestSimulator: (input, mode) => {
      expect(input.deviceId).toBe(device.id);
      expect(mode).toBe("reuse");
      return Effect.succeed(copy.id);
    },
    reserveTestSimulator: (id, owner) => Effect.succeed(id === copy.id && owner === threadId),
    open: (input, context) => {
      expect(input.deviceId).toBe(copy.id);
      expect(context?.testSimulator).toBe("reuse");
      leases.push(context?.agentLeaseId);
      return Effect.succeed({ ...openSession, deviceId: copy.id, temporary: true as const });
    },
  });
  return Effect.gen(function* () {
    const service = yield* Resources.OrchestratorResources;
    const reserve = (owner: ThreadId, id: string) =>
      service.update(
        McpToolAccessTestkit.liveThreadShell(owner),
        { action: "reserve", kind: "device", hostId: device.hostId, targets: [id] },
        true,
      );
    const reference = yield* reserve(threadId, device.id);
    if (reference.status !== "reserved") throw new Error("expected a reference lease");
    yield* service.openDevice(threadId, device, undefined, "reuse");
    expect(yield* reserve(threadId, device.id)).toMatchObject({
      leaseId: reference.leaseId,
      target: device.id,
    });
    expect(yield* reserve(ThreadId.make("other"), copy.id)).toMatchObject({ status: "busy" });
    const own = yield* reserve(threadId, copy.id);
    if (own.status !== "reserved") throw new Error("expected a copy lease");
    yield* service.openDevice(threadId, device, undefined, "reuse");
    expect(leases).toEqual([undefined, own.leaseId]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Resources.layer.pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer)),
        layerDevices,
      ).pipe(Layer.provideMerge(layerSupport)),
    ),
  );
});

it.effect(
  "keeps the same reservation across an Android boot and a retryable cleanup failure",
  () => {
    const emulator = { ...device, platform: "android" as const, id: "Pixel_API_35", booted: false };
    const session = {
      ...openSession,
      platform: emulator.platform,
      openedAs: emulator.id,
      deviceId: "emulator-5554",
    };
    let booted = false;
    let reconnecting = true;
    const layerDevices = makeLayerDevices({
      state: Effect.sync(() => ({
        ...state,
        devices: [booted ? { ...emulator, id: session.deviceId, booted } : emulator],
        sessions: booted ? [session] : [],
      })),
      open: () =>
        Effect.sync(() => {
          booted = true;
          return session;
        }),
      close: (input) => {
        expect(input.deviceId).toBe(session.deviceId);
        return reconnecting
          ? Effect.fail(
              new DeviceHostUnavailableError({ hostId: emulator.hostId, reason: "Reconnecting." }),
            )
          : Effect.void;
      },
    });
    return Effect.gen(function* () {
      const service = yield* Resources.OrchestratorResources;
      const owner = McpToolAccessTestkit.liveThreadShell(threadId);
      const claim = service.update(
        owner,
        {
          action: "reserve",
          kind: "device",
          hostId: emulator.hostId,
          targets: [emulator.id],
        },
        true,
      );
      const lease = yield* claim;
      if (lease.status !== "reserved") throw new Error("expected reservation");
      yield* service.openDevice(threadId, emulator, undefined);
      expect(yield* claim).toMatchObject({ leaseId: lease.leaseId, target: session.deviceId });
      const cleanup = service.update(
        owner,
        { action: "release", leaseId: lease.leaseId, cleanup: true },
        true,
      );
      expect(yield* Effect.flip(cleanup)).toMatchObject({ _tag: "DeviceHostUnavailableError" });
      const other = ThreadId.make("other");
      const opened = { ...emulator, id: session.deviceId };
      expect(yield* service.allowAgentShutdown({ ...session, threadId: other })).toBe(false);
      expect(yield* service.openDevice(other, opened, undefined).pipe(Effect.flip)).toMatchObject({
        _tag: "DeviceToolUnavailableError",
      });
      reconnecting = false;
      expect(yield* cleanup).toEqual({ status: "released" });
      expect(yield* service.allowAgentShutdown({ ...session, threadId: other })).toBe(true);
    }).pipe(
      Effect.provide(
        Resources.layer.pipe(
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(layerLinuxHost),
          Layer.provideMerge(layerDevices),
          Layer.provideMerge(layerSupport),
        ),
      ),
    );
  },
);

it.effect("rejects unavailable agent access before booting or opening a device", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeToolkitLayer({
        list: Effect.succeed(state),
        agentReadinessIfSupported: () =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: "local",
              reason: "Agent access is disabled.",
            }),
          ),
        open: () => Effect.die("Must not boot or register a device when agent access fails"),
      }),
    ),
  ),
);

describe("device targeting across hosts", () => {
  const macHost = {
    id: "mac-mini",
    kind: "ssh" as const,
    label: "Mac Mini",
    platforms: [
      { platform: "ios" as const, available: true },
      { platform: "android" as const, available: true },
    ],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const macIphone = { ...device, hostId: "mac-mini", id: "MAC-UDID", booted: false };
  const hardwareIphone = {
    ...macIphone,
    id: "HARDWARE-UDID",
    booted: true,
    physical: true,
    previewMode: "screenshot" as const,
  };
  const localPixel = {
    hostId: "local",
    id: "Pixel_10",
    platform: "android" as const,
    name: "Pixel 10",
    version: "Android 16",
    booted: false,
    physical: false,
  };
  const macPixel = { ...localPixel, hostId: "mac-mini" };
  const multiHostState = {
    ...state,
    hosts: [...state.hosts, macHost],
    hostStatuses: {
      local: { status: "ready" as const },
      "mac-mini": { status: "ready" as const },
    },
    devices: [device, macIphone, hardwareIphone, localPixel, macPixel],
  };
  const session = (hostId: string, deviceId: string, platform: "ios" | "android") => ({
    threadId,
    hostId,
    deviceId: DeviceId.make(deviceId),
    platform,
    openedAt: "2026-09-08T00:00:00.000Z",
  });

  const run = <A, E, SeedError = never>(
    sessions: ReadonlyArray<ReturnType<typeof session>>,
    program: (calls: {
      readonly opened: Array<{ hostId: string; deviceId: string }>;
      readonly closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
      ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpServer.McpServer>;
    }) => Effect.Effect<A, E, McpServer.McpServer>,
    overrides: Partial<DeviceService.DeviceService["Service"]> = {},
    seedExtraThreads: Effect.Effect<
      void,
      SeedError,
      ProjectionStore.ProjectionStoreV2
    > = Effect.void,
  ) => {
    const opened: Array<{ hostId: string; deviceId: string }> = [];
    const closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }> = [];
    const deviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
      state: Effect.succeed(multiHostState),
      list: Effect.succeed({ ...multiHostState, sessions }),
      agentReadinessIfSupported: () => Effect.succeed(readiness),
      open: (input) =>
        Effect.sync(() => {
          opened.push({ hostId: input.hostId ?? "local", deviceId: input.deviceId });
          return session(input.hostId ?? "local", input.deviceId, input.platform);
        }),
      sessionsForThread: () => Effect.succeed(sessions),
      agentClaims: () => Effect.succeed([]),
      locateDevice: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            multiHostState.devices.find(
              (candidate) =>
                candidate.id === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      locateSession: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            sessions.find(
              (candidate) =>
                candidate.deviceId === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      screenshot: (target) =>
        Effect.succeed({
          device:
            multiHostState.devices.find(
              (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
            ) ?? device,
          png,
        }),
      close: (input) =>
        Effect.sync(() => {
          closed.push({ hostId: input.hostId, deviceId: input.deviceId });
        }),
      agentTarget: () =>
        Effect.succeed({
          agentDeviceId: "MAC-UDID",
          session: "thread-device",
          args: ["--config", "/mac.json", "--session", "thread-device"],
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      ...overrides,
    };
    const call = (name: string, args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    return program({ opened, closed, call }).pipe(
      Effect.scoped,
      Effect.provide(makeToolkitLayer(deviceOverrides, seedExtraThreads)),
    );
  };
  const text = (result: McpSchema.CallToolResult) =>
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n");

  const localOpen = { hostId: device.hostId, deviceId: device.id };
  const macOpen = { hostId: macIphone.hostId, deviceId: macIphone.id };

  it.effect("carries a missed session lookup through a named shutdown", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_close", { ...localOpen, shutdown: true });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("replacement");
        }),
      {
        close: (_, options) => {
          expect(options?.expectedSession).toBeNull();
          return Effect.fail(
            new DeviceHostUnavailableError({
              hostId: device.hostId,
              reason: "Preserved the replacement session.",
            }),
          );
        },
      },
    ),
  );

  it.effect.each([false, true])("guards the original tab on named close (keep %s)", (keep) => {
    const original = session(device.hostId, device.id, "ios");
    return run(
      [original],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_close", { ...localOpen, ...(keep ? { keep } : {}) });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("replacement");
        }),
      {
        close: (_, options) => {
          expect(options?.expectedSession).toBe(original);
          expect(options?.keepTestSimulator === true).toBe(keep);
          return Effect.fail(
            new DeviceHostUnavailableError({
              hostId: device.hostId,
              reason: "Leave the replacement tab open.",
            }),
          );
        },
      },
    );
  });

  it.effect("prefers an open local simulator even with Android available", () =>
    run([openSession], ({ opened, call }) =>
      Effect.gen(function* () {
        yield* call("device_open", { hostId: "local" });
        expect(opened).toEqual([localOpen]);
      }),
    ),
  );

  it.effect("skips other threads' temporary simulators when choosing a default", () =>
    run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          yield* call("device_open", { platform: "ios" });
          expect(opened).toEqual([localOpen]);
        }),
      {
        list: Effect.succeed({
          ...multiHostState,
          devices: [
            { ...device, temporary: true, id: "other" },
            { ...device, booted: false },
          ],
        }),
      },
    ),
  );

  it.effect(
    "never falls back to opening a reference or closing everything for invalid test targets",
    () =>
      run([], ({ opened, closed, call }) =>
        Effect.gen(function* () {
          for (const target of [
            macOpen,
            { hostId: "local" },
            { hostId: "local", deviceId: localPixel.id },
            { ...localOpen, reuseIdentity: "a".repeat(64) },
            { ...localOpen, virtualMachine: "native-tile" },
            { virtualMachine: "native-tile", reuseIdentity: "a".repeat(64) },
          ]) {
            expect(
              (yield* call("device_open", { ...target, testSimulator: "reuse" })).isError,
            ).toBe(true);
          }
          expect((yield* call("device_close", { keep: true })).isError).toBe(true);
          expect(
            (yield* call("device_close", { ...localOpen, keep: true, shutdown: true })).isError,
          ).toBe(true);
          expect(opened).toEqual([]);
          expect(closed).toEqual([]);
        }),
      ),
  );

  it.effect("lists open devices for the current thread", () =>
    run(
      [
        openSession,
        session(macIphone.hostId, macIphone.id, macIphone.platform),
        {
          ...session(macPixel.hostId, macPixel.id, macPixel.platform),
          threadId: ThreadId.make("other-thread"),
        },
      ],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_list", {});
          expect(result.structuredContent).toHaveProperty("open", [localOpen, macOpen]);
        }),
    ),
  );

  it.effect("opens a device on another host, listing only when it is not already known", () => {
    let lists = 0;
    return run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const known = yield* call("device_open", { deviceId: "MAC-UDID", hostId: "MAC MINI" });
          expect(known.isError).toBe(false);
          expect(lists).toBe(0);

          const byId = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(byId.isError).toBe(false);
          const byLabel = yield* call("device_open", { platform: "ios", hostId: "MAC MINI" });
          expect(byLabel.isError).toBe(false);
          expect(lists).toBe(2);
          const hardware = yield* call("device_open", { deviceId: hardwareIphone.id });
          expect(hardware.isError).toBe(false);
          expect(opened).toEqual([
            macOpen,
            macOpen,
            macOpen,
            { hostId: "mac-mini", deviceId: hardwareIphone.id },
          ]);
        }),
      {
        list: Effect.sync(() => {
          lists += 1;
          return multiHostState;
        }),
      },
    );
  });

  it.effect(
    "frees a device from a thread that stopped running and names one that is still running",
    () => {
      const idle = ThreadId.make("thread-idle");
      const gone = ThreadId.make("thread-deleted");
      const running = ThreadId.make("thread-running");
      const waking = ThreadId.make("thread-waking");
      const released: Array<string> = [];
      return run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(false);
            expect(released).toEqual([idle, gone]);
            const { quickStart } = result.structuredContent as { quickStart: string };
            expect(quickStart.split("\n")[0]).toBe(
              "Threads 'Fix login' (thread-running), 'Nightly check' (thread-waking) also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.",
            );
          }),
        {
          agentClaims: (opened) =>
            Effect.succeed(
              [idle, gone, running, waking].map((holder) => ({
                ...session(opened.hostId, opened.deviceId, "ios"),
                threadId: holder,
              })),
            ),
          releaseIdleClaim: (claim, idle) =>
            idle.pipe(
              Effect.tap((isIdle) =>
                Effect.sync(() => {
                  if (isIdle) released.push(claim.threadId);
                }),
              ),
            ),
        },
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          // A dev server left running does not keep the device.
          yield* seedIdleThreadWithBackground(projections, idle, "Idle thread", [
            { kind: "command", taskId: "task-1", description: "vp run dev" },
          ]);
          // A scheduled wakeup resumes the thread, so it keeps the device.
          yield* seedIdleThreadWithBackground(projections, waking, "Nightly check", [
            { kind: "background_task", taskId: "claude-scheduled-wakeup" },
          ]);
          yield* seedThread(projections, running, "Fix login", "running");
        }),
      );
    },
  );

  it.effect("writes a Windows launcher path as a PowerShell command", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { platform: "android", hostId: "local" });
          const { quickStart } = result.structuredContent as { quickStart: string };
          expect(quickStart).toContain(
            "  & 'C:\\Users\\O''Neil\\T3 Code\\O’’Brien\\agent-device.cmd' snapshot -i  #",
          );
        }),
      {
        agentLauncher: () =>
          Effect.succeedSome("C:\\Users\\O'Neil\\T3 Code\\O’Brien\\agent-device.cmd"),
      },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("binds the launcher to the id the device booted with", () => {
    const targets: Array<string> = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10", hostId: "mac-mini" });
          expect(result.isError).toBe(false);
          expect(targets).toEqual(["emulator-5554", "emulator-5554"]);
        }),
      {
        open: (input) =>
          Effect.succeed(session(input.hostId ?? "local", "emulator-5554", "android")),
        agentTarget: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return { agentDeviceId: target.deviceId, session: "thread-device", args: [] };
          }),
        agentLauncher: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return Option.some("/state/device/targets/thread-device/agent-device");
          }),
      },
    );
  });

  it.effect("advises calling device_list when locateDevice or open reports a listing failure", () =>
    Effect.gen(function* () {
      const listFailure = new DeviceService.DeviceListFailedError({
        deviceId: DeviceId.make("Medium_Phone"),
        hosts: [{ id: "local", label: "This machine", detail: "hub unreachable" }],
      });
      const expected =
        "Device Medium_Phone is not in the last device list, and listing devices failed on This machine (hub unreachable). Call device_list to retry.";
      yield* run(
        [],
        ({ opened, call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "Medium_Phone" });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
            expect(opened).toEqual([]);
          }),
        { locateDevice: () => Effect.fail(listFailure) },
      );
      yield* run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", {
              deviceId: "Pixel_10",
              hostId: "local",
            });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
          }),
        {
          open: () =>
            Effect.fail(
              new DeviceOperationError({
                operation: "list",
                reason: "request_failed",
                cause: listFailure,
              }),
            ),
        },
      );
    }),
  );
  it.effect("screenshots an open device by id on whichever host it is on", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
        const byLabel = yield* call("device_screenshot", { hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(byLabel.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
      }),
    ),
  );

  it.effect.each(["request_failed", "hub_rejected"] as const)(
    "points a %s screenshot at the bound agent-device command",
    (reason) =>
      run(
        [session("mac-mini", "MAC-UDID", "ios")],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(true);
            expect(text(result)).toMatch(/agent-device.*screenshot/);
          }),
        {
          screenshot: () =>
            Effect.fail(
              new DeviceOperationError({ operation: "screenshot", reason, cause: "hub failure" }),
            ),
        },
      ),
  );

  it.effect("closes an open device on its host and treats an unopened one as closed", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ closed, call }) =>
      Effect.gen(function* () {
        expect((yield* call("device_close", { deviceId: "MAC-UDID" })).isError).toBe(false);
        expect((yield* call("device_close", { deviceId: "Pixel_9" })).isError).toBe(false);
        expect((yield* call("device_close", { hostId: "MAC MINI" })).isError).toBe(false);
        const unknown = yield* call("device_close", { hostId: "unknown-host" });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("No device host unknown-host.");
        expect(closed).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: undefined, deviceId: "Pixel_9" },
          { hostId: "mac-mini", deviceId: undefined },
        ]);
      }),
    ),
  );
});

it.effect("recovers the build line and cleans only closed, lease-owned output", () =>
  Effect.gen(function* () {
    const real = yield* ThreadManagementService.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const next = ThreadId.make("queued-builder");
    const wakes: string[] = [];
    let free = 11;
    let stopped = false;
    const modes: string[] = [];
    let readyText = "";
    const write = yield* QueueWrite;
    let full = false;
    let retries = 0;
    let isOpen = false;
    const start = makeBuildQueue().pipe(
      Effect.provideService(BuildOpenFiles, () => Effect.sync(() => isOpen)),
      Effect.provideService(BuildDisk, async () => free),
      Effect.provideService(QueueWrite, async (file, data) => {
        // Stays full until the queue gives up the space it holds in reserve.
        if (full && NodeFS.existsSync(file.replace(/tmp$/, "reserve"))) {
          retries++;
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        full = false;
        await write(file, data);
      }),
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        ...real,
        getThreadShell: (id) =>
          Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: RunId.make("newer") }),
            latestRunStopRequested: false,
          }),
        getProjectThreadRecords: ({ threadId: id }, _, filter) => {
          const shell = McpToolAccessTestkit.liveThreadShell(id);
          const projection = McpToolAccessTestkit.idleThreadProjection(shell);
          return Effect.succeed({
            ...projection,
            runs:
              stopped && id === threadId && filter?.runIds?.includes(RunId.make("run:mcp-test"))
                ? [
                    {
                      id: RunId.make("run:mcp-test"),
                      threadId: id,
                      ordinal: 1,
                      providerInstanceId: codexInstanceId,
                      modelSelection: shell.modelSelection,
                      providerThreadId: null,
                      userMessageId: MessageId.make("original"),
                      rootNodeId: null,
                      activeAttemptId: null,
                      status: "interrupted" as const,
                      requestedAt: EPOCH,
                      startedAt: EPOCH,
                      completedAt: EPOCH,
                      checkpointId: null,
                      contextHandoffId: null,
                    },
                  ]
                : [],
          });
        },
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") {
              wakes.push(command.threadId);
              expect(command.dispatchMode.type).toBe("queue_after_active");
              if (!command.notification) readyText = command.text;
              modes.push(
                command.notification?.source.kind === "command" &&
                  command.notification.source.buildDiskWarning
                  ? "warning"
                  : "ready",
              );
            }
            return { sequence: 1, storedEvents: [] };
          }),
      }),
    );
    const reserve = (id: ThreadId) => ({
      owner: McpToolAccessTestkit.liveThreadShell(id),
      input: { action: "reserve" as const, kind: "build" as const, minFreeGiB: 19 },
    });
    const output = Effect.fnUntraced(function* (queue: Effect.Success<typeof start>, id: ThreadId) {
      const result = yield* queue(reserve(id));
      if (result.status !== "reserved" || !result.outputDir)
        throw new Error("Expected build output");
      yield* fs.writeFileString(result.outputDir + "/artifact", "compiled");
      return { ...result, outputDir: result.outputDir };
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* start;
        expect(yield* queue(reserve(threadId))).toMatchObject({
          status: "queued",
          position: 1,
          freeGiB: 11,
          minFreeGiB: 19,
        });
        expect(yield* queue(reserve(next))).toMatchObject({ status: "queued", position: 2 });
        expect(wakes).toEqual([]);
      }),
    );
    free = 20;
    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* start;
        // The reason describes the line after this call's own admission.
        expect(yield* queue(undefined)).toMatchObject({
          queue: [{ threadId: next, reason: expect.stringContaining("active native build") }],
        });
        yield* queue(undefined);
        expect(wakes).toEqual([threadId]);
        expect(readyText).toContain("native false");
        free = 15;
        // Too little room at confirmation gives the slot back, first in line.
        expect(yield* queue(reserve(threadId))).toMatchObject({ status: "queued", position: 1 });
        free = 20;
        const first = yield* output(queue, threadId);
        free = 15;
        expect(yield* queue(reserve(threadId))).toMatchObject({ leaseId: first.leaseId });
        const request = reserve(threadId);
        expect(
          yield* Effect.isFailure(
            queue({ ...request, input: { ...request.input, minFreeGiB: 25 } }),
          ),
        ).toBe(true);
        expect(yield* queue(undefined)).toMatchObject({ leases: [{ disk: { minFreeGiB: 19 } }] });
        free = 26;
        expect(
          yield* queue({ ...request, input: { ...request.input, minFreeGiB: 25 } }),
        ).toMatchObject({ disk: { minFreeGiB: 25 } });
        return first;
      }),
    );
    const queue = yield* start;
    expect(yield* queue(undefined)).toMatchObject({
      leases: [{ leaseId: first.leaseId }],
      queue: [{ threadId: next }],
    });
    const cancelled = reserve(ThreadId.make("cancelled-builder"));
    const queued = yield* queue(cancelled);
    if (queued.status !== "queued") throw new Error("Expected a queued request");
    full = true;
    // A new request leaves the reserve for the saves that active builds depend on.
    expect(yield* Effect.isFailure(queue(reserve(ThreadId.make("late-builder"))))).toBe(true);
    yield* queue({ ...cancelled, input: { action: "release", leaseId: queued.leaseId } });
    expect(retries).toBe(2);
    free = 12;
    // The disk can fill before the first warning, whose episode is saved before it is sent.
    full = true;
    yield* queue(undefined);
    yield* queue(undefined);
    expect(retries).toBe(3);
    expect(wakes).toEqual([threadId, threadId]);
    expect(modes).toEqual(["ready", "warning"]);
    stopped = true;
    yield* queue(undefined);
    expect(wakes).toEqual([threadId, threadId]);
    free = 20;
    yield* queue(undefined);
    expect(wakes).toEqual([threadId, threadId, next]);
    const second = yield* output(queue, next);
    const release = Effect.fnUntraced(function* (leaseId: string) {
      yield* queue({ owner: reserve(next).owner, input: { action: "release", leaseId } });
      yield* queue(undefined);
    });
    expect(yield* fs.exists(first.outputDir)).toBe(false);
    isOpen = true;
    full = true;
    yield* release(second.leaseId);
    expect(retries).toBe(4);
    expect(yield* fs.exists(second.outputDir)).toBe(true);
    isOpen = false;
    yield* TestClock.adjust("1 minute");
    yield* queue(undefined);
    expect(yield* fs.exists(second.outputDir)).toBe(false);
    const third = yield* output(queue, next);
    const outside = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(outside + "/sentinel", "safe");
    yield* fs.symlink(outside, third.outputDir + "/linked");
    yield* release(third.leaseId);
    expect(yield* fs.exists(third.outputDir)).toBe(false);
    expect(yield* fs.readFileString(outside + "/sentinel")).toBe("safe");
    const fourth = yield* output(queue, next);
    yield* fs.rename(fourth.outputDir, fourth.outputDir + "-moved");
    yield* fs.symlink(outside, fourth.outputDir);
    yield* release(fourth.leaseId);
    expect(yield* fs.readFileString(outside + "/sentinel")).toBe("safe");
    for (const name of [
      ".git",
      "worktrees",
      "library",
      "reports",
      "userdata",
      "CleanShot",
      "backups",
      "snapshots",
      "VMs",
      "CoreSimulator",
      "Devices",
      "guest.utm",
    ]) {
      const guarded = yield* output(queue, next);
      yield* fs.makeDirectory(guarded.outputDir + "/" + name);
      yield* release(guarded.leaseId);
      expect(yield* fs.exists(guarded.outputDir + "/" + name)).toBe(true);
    }
    const kept = yield* output(queue, next);
    yield* queue({
      owner: reserve(next).owner,
      input: { action: "release", leaseId: kept.leaseId, keepOutput: true },
    });
    yield* queue(undefined);
    expect(yield* fs.exists(kept.outputDir)).toBe(true);
    const fifth = yield* output(queue, next);
    // Rechecking a guarded folder saves its record, which may also use the reserve.
    yield* TestClock.adjust("1 minute");
    full = true;
    yield* queue(undefined);
    expect(retries).toBe(5);
    full = true;
    yield* TestClock.adjust("61 minutes");
    yield* queue(undefined);
    expect(retries).toBe(6);
    // The guarded folders above are due for another check, but output that just expired goes first.
    yield* queue(undefined);
    expect(yield* fs.exists(fifth.outputDir)).toBe(false);
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("runs a second build only with room, keeping saved leases and output apart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const real = yield* ThreadManagementService.ThreadManagementService;
    const host = yield* HostResources.HostResources;
    const probes = yield* HostResources.HostSystemProbes;
    const file = stateDir + "/build-queue.json";
    const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => ThreadId.make(id)) as [
      ThreadId,
      ThreadId,
      ThreadId,
      ThreadId,
    ];
    let free: number | null = 30;
    let load = 1;
    let memory = 48;
    const warned: string[] = [];
    const receipts = new Set<string>();
    const write = yield* QueueWrite;
    let crash = false;
    let failWrite = false;
    let isOpen = false;
    const start = makeBuildQueue().pipe(
      Effect.provideService(BuildOpenFiles, () => Effect.sync(() => isOpen)),
      Effect.provideService(BuildDisk, async () => {
        if (free === null) throw new Error("unreadable");
        return free;
      }),
      Effect.provideService(QueueWrite, async (path, data) => {
        if (failWrite) throw new Error("stopped before saving");
        await write(path, data);
      }),
      Effect.provideService(HostResources.HostSystemProbes, { ...probes, loadavg: () => [load] }),
      Effect.provideService(HostResources.HostResources, {
        ...host,
        read: Effect.map(host.read, (snapshot) => ({
          ...snapshot,
          availableMemoryBytes: memory * 2 ** 30,
        })),
      }),
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        ...real,
        getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
        hasAcceptedReceipt: (id) => Effect.sync(() => receipts.has(id)),
        dispatch: (command) =>
          Effect.sync(() => {
            receipts.add(command.commandId);
            failWrite = crash;
            if (command.type === "message.dispatch" && command.notification)
              warned.push(command.threadId);
            return { sequence: 1, storedEvents: [] };
          }),
      }),
    );
    const reserve = (
      id: ThreadId,
      input: { native?: boolean; minFreeGiB?: number; stopFreeGiB?: number } = {},
    ) => ({
      owner: McpToolAccessTestkit.liveThreadShell(id),
      input: { action: "reserve" as const, kind: "build" as const, ...input },
    });
    const output = Effect.fnUntraced(function* (result: OrchestratorResourceResult) {
      if (result.status !== "reserved" || !result.outputDir) throw new Error("Expected a lease");
      yield* fs.writeFileString(result.outputDir + "/artifact", "compiled");
      return { leaseId: result.leaseId, outputDir: result.outputDir };
    });
    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* start;
        return yield* output(yield* queue(reserve(a, { minFreeGiB: 10, stopFreeGiB: 5 })));
      }),
    );
    // Rewrite it as the version that allowed one build saved it.
    const waiting = (id: ThreadId, digit: string) => ({
      leaseId: `build-${digit.repeat(36)}`,
      threadId: id,
      runId: null,
      projectId,
      minFreeGiB: 18,
      stopFreeGiB: 13,
      keepOutput: false,
    });
    const { native: _, ...held } = JSON.parse(yield* fs.readFileString(file)).held;
    yield* fs.writeFileString(
      file,
      JSON.stringify({ line: [waiting(b, "b"), waiting(c, "c")], held, pending: [] }),
    );
    const { second, stuck } = yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* start;
        expect(yield* queue(undefined)).toMatchObject({
          leases: [{ threadId: a }],
          queue: [
            { threadId: b, reason: expect.stringContaining("active native build") },
            { threadId: c, reason: expect.stringContaining("reserve again now with native false") },
          ],
        });
        const suite = reserve(b, { native: false });
        expect(yield* queue(suite)).toMatchObject({
          reason: expect.stringContaining("Waiting to see"),
        });
        load = 7;
        yield* TestClock.adjust("3 minutes");
        // Both budgets plus the higher floor: 5 + 5 + 13.
        free = 22;
        expect(yield* queue(suite)).toMatchObject({
          reason: expect.stringContaining("need 23 GiB"),
        });
        free = 23;
        expect(yield* queue(suite)).toMatchObject({ reason: expect.stringContaining("too busy") });
        load = 0;
        expect(yield* queue(suite)).toMatchObject({
          reason: expect.stringContaining("Cannot measure"),
        });
        load = 1;
        memory = 15;
        expect(yield* queue(suite)).toMatchObject({
          reason: expect.stringContaining("free memory"),
        });
        // A request that would fit does not pass the head of the line.
        expect(yield* queue(reserve(d, { native: false, minFreeGiB: 1 }))).toMatchObject({
          status: "queued",
          position: 3,
          reason: "Waiting for the build slot.",
        });
        memory = 48;
        // Admitted and woken by the loop, then the room goes before the agent confirms.
        const woken = yield* queue(undefined);
        if (woken.status !== "listed" || !woken.leases[1]?.outputDir)
          throw new Error("Expected a second lease");
        free = 22;
        expect(yield* queue(suite)).toMatchObject({
          status: "queued",
          position: 1,
          reason: expect.stringContaining("need 23 GiB"),
        });
        // Output that cannot be deleted waits on record, not in the way of a second build.
        const stuck = woken.leases[1].outputDir;
        isOpen = true;
        expect(yield* queue(undefined)).toMatchObject({
          leases: [{ threadId: a }],
          kept: [{ outputDir: stuck }],
        });
        // Giving the slot back again leaves that record alone.
        free = 23;
        expect(yield* queue(undefined)).toMatchObject({
          leases: [{ threadId: a }, { threadId: b }],
        });
        free = 22;
        expect(yield* queue(suite)).toMatchObject({ status: "queued", position: 1 });
        isOpen = false;
        expect(yield* queue(undefined)).toMatchObject({ kept: [{ outputDir: stuck }] });
        isOpen = true;
        free = 23;
        const second = yield* output(yield* queue(suite));
        expect(yield* queue(reserve(c, { native: false }))).toMatchObject({ status: "queued" });
        expect(yield* Effect.isFailure(queue(reserve(b, { native: true })))).toBe(true);
        expect(yield* Effect.isFailure(queue(reserve(b, { minFreeGiB: 20 })))).toBe(true);
        // The same allowance above a higher floor still needs room for both.
        expect(
          yield* Effect.isFailure(queue(reserve(b, { minFreeGiB: 20, stopFreeGiB: 15 }))),
        ).toBe(true);
        return { second, stuck };
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* start;
        expect(yield* queue(undefined)).toMatchObject({
          leases: [{ threadId: a }, { threadId: b }],
          queue: [{ threadId: c }, { threadId: d }],
          // Only the stuck folder: the output of both active builds has an owner.
          kept: [{ outputDir: stuck, reason: expect.stringContaining("files in it open") }],
        });
        isOpen = false;
        free = 12;
        yield* queue(undefined);
        expect(warned).toEqual([a, b]);
        // Hovering at the floor or losing the reading stays in the same episode.
        for (const reading of [13.9, 12.9, null, 12.9]) {
          free = reading;
          yield* TestClock.adjust("1 minute");
          // The poll may still be cleaning up. This pass reads the disk before it changes again.
          yield* queue(undefined);
        }
        expect(warned).toEqual([a, b]);
        free = 5.5;
        yield* queue({
          owner: reserve(b).owner,
          input: { action: "release", leaseId: second.leaseId },
        });
        expect(yield* fs.readFileString(first.outputDir + "/artifact")).toBe("compiled");
        yield* queue(undefined);
        expect(yield* fs.exists(second.outputDir)).toBe(false);
        free = null;
        yield* TestClock.adjust("1 minute");
        yield* queue(undefined);
        expect(warned).toEqual([a, b]);
        // The warning at b's floor must not use up the one at a's, even if the server stops between
        // sending a warning and saving it.
        free = 20;
        yield* queue(reserve(a));
        free = 4;
        crash = true;
        expect(yield* Effect.isFailure(queue(undefined))).toBe(true);
        expect(warned).toEqual([a, b, a]);
      }),
    );
    crash = failWrite = false;
    const queue = yield* start;
    yield* queue(undefined);
    expect(warned).toEqual([a, b, a]);
    free = 20;
    yield* TestClock.adjust("1 minute");
    yield* queue(undefined);
    free = 4;
    yield* queue(undefined);
    expect(warned).toEqual([a, b, a, a]);
    expect(yield* fs.exists(stuck)).toBe(false);
    expect(yield* fs.readFileString(first.outputDir + "/artifact")).toBe("compiled");
  }).pipe(Effect.provide(layerSupport)),
);

/** A build queue whose clock only `clock.minutes` moves, so its 30-second poll never runs. */
const cleanupFixture = Effect.gen(function* () {
  const real = yield* ThreadManagementService.ThreadManagementService;
  const fs = yield* FileSystem.FileSystem;
  const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  // File change times are real, so the clock starts at one.
  const now = Option.getOrThrow((yield* fs.stat(outside)).mtime).getTime();
  const testClock = yield* Clock.Clock;
  const time = (): number => now + clock.minutes * 60_000;
  const clock = {
    ...testClock,
    minutes: 0,
    currentTimeMillisUnsafe: time,
    currentTimeMillis: Effect.sync(time),
    sleep: () => Effect.never,
  };
  const openFiles = {
    check: (() => Effect.succeed(false)) as Effect.Success<typeof BuildOpenFiles>,
  };
  const start = Effect.map(
    makeBuildQueue(),
    (update) => (call: Parameters<typeof update>[0]) =>
      update(call).pipe(Effect.provideService(Clock.Clock, clock)),
  ).pipe(
    Effect.provideService(Clock.Clock, clock),
    Effect.provideService(BuildDisk, async () => 100),
    Effect.provideService(BuildOpenFiles, (dir, run) => openFiles.check(dir, run)),
    Effect.provideService(ThreadManagementService.ThreadManagementService, {
      ...real,
      getThreadShell: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id),
          latestRunStopRequested: false,
        }),
      getProjectThreadRecords: ({ threadId: id }) =>
        Effect.succeed(
          McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
        ),
    }),
  );
  type Queue = Effect.Success<typeof start>;
  const owner = McpToolAccessTestkit.liveThreadShell(threadId);
  const build = Effect.fnUntraced(function* (queue: Queue) {
    const lease = yield* queue({ owner, input: { action: "reserve", kind: "build" } });
    if (lease.status !== "reserved" || !lease.outputDir) throw new Error("Expected a lease");
    return { leaseId: lease.leaseId, dir: lease.outputDir };
  });
  const write = Effect.fnUntraced(function* (file: string, text = "x") {
    yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    yield* fs.writeFileString(file, text);
  });
  const kept = Effect.fnUntraced(function* (queue: Queue, dir: string) {
    const listed = yield* queue({ owner, input: { action: "list" } });
    return listed.status === "listed"
      ? listed.kept?.find(({ outputDir }) => outputDir === dir)?.reason
      : undefined;
  });
  /** Ends the reservation and lets one cleanup pass run. */
  const release = Effect.fnUntraced(function* (
    queue: Queue,
    leaseId: string,
    keepOutput?: boolean,
  ) {
    yield* queue({ owner, input: { action: "release", leaseId, keepOutput } });
    yield* queue(undefined);
  });
  /** Each restart reads the same record. */
  const restart = Effect.fnUntraced(function* (day: number, passes: number) {
    clock.minutes = day * 24 * 60;
    const queue = yield* start;
    for (let pass = 0; pass < passes; pass++) yield* queue(undefined);
    return queue;
  });
  /** Electron's own fs cannot delete .asar files; its unpatched copy can. */
  const withUnpatchedFs = <A, E, R>(
    promises: Partial<typeof NodeFSP>,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const getBuiltinModule = process.getBuiltinModule;
        return vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) => {
          const nodeFs = getBuiltinModule("node:fs");
          return id === "original-fs"
            ? { ...nodeFs, promises: { ...nodeFs.promises, ...promises } }
            : getBuiltinModule(id);
        }) as typeof getBuiltinModule);
      }),
      () => effect,
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
  const recordFile = `${(yield* ServerConfig.ServerConfig).stateDir}/build-queue.json`;
  return {
    fs,
    outside,
    clock,
    openFiles,
    start,
    owner,
    build,
    write,
    kept,
    release,
    restart,
    withUnpatchedFs,
    recordFile,
  };
});

it.effect("deletes ordinary build output and keeps the rest on record with a reason", () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture;
    const { fs, outside, build, write, kept, release, restart, recordFile } = fixture;
    const { ordinary, worktree, repository, asked, active } = yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* fixture.start;
        const ordinary = yield* build(queue);
        for (const file of ["Index/VM/a", "home/Library/a", "home/userdata/a", "app/x.utm/a"])
          yield* write(`${ordinary.dir}/${file}`);
        yield* write(`${ordinary.dir}/repo/.git/worktrees/w/gitdir`, `${ordinary.dir}/w/.git\n`);
        yield* write(`${ordinary.dir}/w/.git`, `gitdir: ${ordinary.dir}/repo/.git/worktrees/w\n`);
        yield* write(`${ordinary.dir}/repo/sub/.git`, "gitdir: ../.git/modules/sub\n");
        const rm = vi.fn(NodeFSP.rm);
        yield* fixture.withUnpatchedFs({ rm }, release(queue, ordinary.leaseId));
        expect(rm).toHaveBeenCalledWith(ordinary.dir, { recursive: true });

        const worktree = yield* build(queue);
        yield* write(`${outside}/main/.git/worktrees/w/HEAD`);
        yield* write(`${worktree.dir}/deep/w/.git`, `gitdir: ${outside}/main/.git/worktrees/w\n`);
        yield* release(queue, worktree.leaseId);
        // The worktree may be on a disk that is not connected now.
        const repository = yield* build(queue);
        yield* write(`${repository.dir}/main/.git/worktrees/w/gitdir`, `${outside}/away/w/.git\n`);
        yield* release(queue, repository.leaseId);
        const asked = yield* build(queue);
        yield* release(queue, asked.leaseId, true);
        const active = yield* build(queue);
        return { ordinary, worktree, repository, asked, active };
      }),
    );
    expect(yield* fs.exists(ordinary.dir)).toBe(false);

    // None of these are on record, as after a crash. The last one is a link to other files.
    const root = asked.dir.slice(0, asked.dir.lastIndexOf("/"));
    const idle = `${root}/build-00000000-0000-4000-8000-000000000001`;
    const linked = `${root}/build-00000000-0000-4000-8000-000000000002`;
    const renamed = `${root}/kept-by-hand`;
    yield* write(`${idle}/deep/artifact`);
    yield* write(`${renamed}/artifact`);
    yield* write(`${outside}/sentinel`, "safe");
    yield* fs.symlink(outside, linked);

    yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* restart(0, 2);
        expect(yield* kept(queue, worktree.dir)).toContain("a repository outside this folder");
        expect(yield* kept(queue, repository.dir)).toContain("a Git worktree outside this folder");
        expect(yield* kept(queue, asked.dir)).toContain("asked to keep it");
        expect(yield* kept(queue, idle)).toContain("No build reservation names this folder");
        expect(yield* kept(queue, active.dir)).toBeUndefined();
        expect(yield* fs.readFileString(`${root}/why-these-folders-remain.txt`)).toMatch(
          /^build-\S+: .*a repository outside this folder\.$/m,
        );
        expect(yield* fs.exists(active.dir)).toBe(true);
      }),
    );
    yield* fs.remove(`${worktree.dir}/deep`, { recursive: true });
    // The disk can get another device number when the computer restarts.
    const saved = yield* fs.readFileString(recordFile);
    yield* fs.writeFileString(recordFile, saved.replaceAll(/"identity":"\d+-/g, '"identity":"1-'));
    yield* restart(6, 6).pipe(Effect.scoped);
    expect(yield* fs.exists(active.dir)).toBe(false);
    expect(yield* fs.exists(worktree.dir)).toBe(false);
    expect(yield* fs.exists(idle)).toBe(true);
    yield* restart(8, 6).pipe(Effect.scoped);
    expect(yield* fs.exists(idle)).toBe(false);
    for (const dir of [repository.dir, asked.dir, renamed, linked])
      expect(yield* fs.exists(dir)).toBe(true);
    expect(yield* fs.readFileString(`${outside}/sentinel`)).toBe("safe");

    // Older versions drop `kept`, and never recorded output an agent asked to keep.
    const older = JSON.parse(yield* fs.readFileString(recordFile)) as { kept?: unknown };
    delete older.kept;
    yield* fs.writeFileString(recordFile, JSON.stringify(older));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* restart(20, 1);
        // The date is saved before anything else happens, so a restart does not reset the wait.
        expect(yield* fs.readFileString(recordFile)).toContain('"foundAt"');
        for (let pass = 0; pass < 3; pass++) yield* queue(undefined);
        const due = DateTime.formatIso(
          DateTime.makeUnsafe(fixture.clock.currentTimeMillisUnsafe() + 7 * 24 * 60 * 60_000),
        ).slice(0, 10);
        expect(yield* kept(queue, asked.dir)).toContain(`deletes it after ${due}`);
        expect(yield* fs.readFileString(`${root}/why-these-folders-remain.txt`)).toContain(due);
      }),
    );
    yield* restart(26, 4).pipe(Effect.scoped);
    expect(yield* fs.exists(asked.dir)).toBe(true);
    yield* restart(28, 4).pipe(Effect.scoped);
    expect(yield* fs.exists(asked.dir)).toBe(false);
    expect(yield* fs.exists(repository.dir)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layerSupport)),
);

it.effect("retries build output it cannot check or delete less and less often", () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture;
    const { fs, outside, clock, openFiles, owner, build, write, kept, release } = fixture;
    const checkForReal = yield* BuildOpenFiles;
    const queue = yield* fixture.start;

    // Real lsof, where it is sure to exist.
    if ((yield* HostProcess.Platform) === "darwin") {
      openFiles.check = checkForReal;
      const used = yield* build(queue);
      yield* write(`${used.dir}/artifact`);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fs.open(`${used.dir}/artifact`);
          yield* release(queue, used.leaseId);
          expect(yield* kept(queue, used.dir)).toContain("has files in it open");
        }),
      );
      clock.minutes += 1;
      yield* queue(undefined);
      expect(yield* fs.exists(used.dir)).toBe(false);
    }

    // lsof that is missing, fails, or stops halfway.
    let checks = 0;
    let result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>;
    openFiles.check = (dir) => {
      checks++;
      return checkForReal(dir, () => result);
    };
    const ended = (code: number, stderr = "") =>
      Effect.succeed({
        stdout: "",
        stderr,
        code: ChildProcessSpawner.ExitCode(code),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
    const unchecked = yield* build(queue);
    yield* write(`${unchecked.dir}/notes`);
    result = Effect.fail(
      new ProcessRunner.ProcessTimeoutError({
        command: "lsof",
        argumentCount: 0,
        timeoutMs: 20_000,
      }),
    );
    yield* release(queue, unchecked.leaseId);
    expect(yield* kept(queue, unchecked.dir)).toContain("could not tell whether its files");
    for (const [minutes, total, next] of [
      [0, 1, ended(127, "lsof: not found")],
      [1, 2, ended(1, "lsof: permission denied")],
      [1, 2, ended(0)],
      [1, 3, ended(0)],
      [3, 3, ended(0)],
      [1, 4, ended(0)],
    ] as const) {
      result = next;
      clock.minutes += minutes;
      yield* queue(undefined);
      expect(checks).toBe(total);
    }
    expect(yield* fs.exists(unchecked.dir)).toBe(true);

    // The queue answers while a check runs.
    const checking = yield* Deferred.make<void>();
    const checked = yield* Deferred.make<boolean>();
    openFiles.check = () =>
      Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(checked)));
    clock.minutes += 8;
    const pass = yield* Effect.forkChild(queue(undefined));
    yield* Deferred.await(checking);
    expect(yield* queue({ owner, input: { action: "list" } })).toMatchObject({ status: "listed" });
    // Someone edits a file and closes it before the check gets to it.
    yield* write(`${unchecked.dir}/notes`, "edited");
    yield* Deferred.succeed(checked, false);
    yield* Fiber.join(pass);
    expect(yield* kept(queue, unchecked.dir)).toContain("changed while CCode was checking");
    expect(yield* fs.readFileString(`${unchecked.dir}/notes`)).toBe("edited");
    openFiles.check = () => Effect.succeed(false);
    clock.minutes += 60;
    yield* queue(undefined);
    expect(yield* fs.exists(unchecked.dir)).toBe(false);

    // Read-only folders go, and nothing they link to changes.
    const readOnly = yield* build(queue);
    yield* write(`${outside}/linked/artifact`);
    yield* fs.link(`${outside}/linked/artifact`, `${readOnly.dir}/hard-link`);
    yield* fs.chmod(`${outside}/linked/artifact`, 0o444);
    yield* fs.chmod(`${outside}/linked`, 0o555);
    yield* write(`${readOnly.dir}/mod/pkg/artifact`);
    yield* fs.symlink(`${outside}/linked`, `${readOnly.dir}/mod/pkg/link`);
    yield* fs.chmod(`${readOnly.dir}/mod/pkg`, 0o555);
    yield* fs.chmod(`${readOnly.dir}/mod`, 0o555);
    yield* release(queue, readOnly.leaseId);
    expect(yield* fs.exists(readOnly.dir)).toBe(false);
    expect((yield* fs.stat(`${outside}/linked`)).mode & 0o777).toBe(0o555);
    expect((yield* fs.stat(`${outside}/linked/artifact`)).mode & 0o777).toBe(0o444);
    yield* fs.chmod(`${outside}/linked`, 0o755);

    // A disk mounted at the folder itself or inside it has its own device number.
    const mounted = yield* build(queue);
    yield* write(`${mounted.dir}/disk/artifact`);
    const withDiskAt = (disk: string) =>
      fixture.withUnpatchedFs(
        {
          lstat: (async (target: string, options: { bigint: true }) => {
            const info = await NodeFSP.lstat(target, options);
            if (target === disk || target.startsWith(`${disk}/`)) info.dev += 1n;
            return info;
          }) as typeof NodeFSP.lstat,
        },
        queue(undefined),
      );
    yield* queue({ owner, input: { action: "release", leaseId: mounted.leaseId } });
    yield* withDiskAt(mounted.dir);
    expect(yield* kept(queue, mounted.dir)).toContain("mounted at this folder");
    clock.minutes += 1;
    yield* withDiskAt(`${mounted.dir}/disk`);
    expect(yield* kept(queue, mounted.dir)).toContain('mounted at "disk"');
    // A Linux bind mount has the same device number, so only the mount table shows it.
    const withMountTable = (table: string | undefined) =>
      fixture.withUnpatchedFs(
        {
          readFile: (async (file: string, encoding: "utf8") => {
            if (file !== "/proc/self/mountinfo") return NodeFSP.readFile(file, encoding);
            if (table === undefined) throw new Error("unreadable");
            return table;
          }) as typeof NodeFSP.readFile,
        },
        queue(undefined),
      );
    const mountAt = (dir: string) => `36 25 8:1 /cache ${dir} rw,relatime - ext4 /dev/sda1 rw\n`;
    for (const [table, reason] of [
      [mountAt(`${mounted.dir}/my\\040disk`), 'mounted at "my disk"'],
      [mountAt(mounted.dir), "mounted at this folder"],
      [undefined, "could not check"],
    ] as const) {
      clock.minutes += 60;
      yield* withMountTable(table);
      expect(yield* kept(queue, mounted.dir)).toContain(reason);
    }
    clock.minutes += 60;
    yield* queue(undefined);
    expect(yield* fs.exists(mounted.dir)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layerSupport)),
);

it.effect("keeps the 7-day wait of an unrecorded build folder after a failed delete", () =>
  Effect.gen(function* () {
    const { fs, clock, openFiles, start, build, write, release, restart, withUnpatchedFs } =
      yield* cleanupFixture;
    const stray = yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* start;
        const { leaseId, dir } = yield* build(queue);
        yield* release(queue, leaseId);
        return dir.replace(/build-[^/]+$/, "build-00000000-0000-4000-8000-000000000001");
      }),
    );
    yield* write(`${stray}/artifact`);
    yield* restart(0, 2).pipe(Effect.scoped);
    const queue = yield* restart(8, 1);
    openFiles.check = () => Effect.succeed(true);
    yield* queue(undefined);
    expect(yield* fs.exists(stray)).toBe(true);
    openFiles.check = () => Effect.succeed(false);
    clock.minutes += 1;
    const rm = vi.fn(async () => {
      throw new Error("busy");
    });
    yield* withUnpatchedFs({ rm }, queue(undefined));
    expect(rm).toHaveBeenCalledOnce();
    // Someone started using it. File times are real, so the change is placed ahead of the clock.
    clock.minutes += 2;
    const changed = BigInt(clock.currentTimeMillisUnsafe());
    yield* withUnpatchedFs(
      {
        lstat: (async (target: string, options: { bigint: true }) => {
          const info = await NodeFSP.lstat(target, options);
          if (target.endsWith("/artifact")) info.ctimeMs = changed;
          return info;
        }) as typeof NodeFSP.lstat,
      },
      queue(undefined),
    );
    expect(yield* fs.exists(stray)).toBe(true);
    clock.minutes += 8 * 24 * 60;
    yield* queue(undefined);
    expect(yield* fs.exists(stray)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layerSupport)),
);
