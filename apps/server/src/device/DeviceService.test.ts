import { describe, expect, it } from "@effect/vitest";
import { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DeviceId,
  DeviceHostId,
  DeviceOperationError,
  LOCAL_DEVICE_HOST_ID,
  type DeviceSummary,
  type SshDeviceHostConfig,
  type DeviceSession,
} from "@t3tools/contracts/device";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "../mcp/McpToolAccess.testkit.ts";
import { layerIdleHost } from "../../testkit/McpToolkitSupport.ts";
import * as Resources from "../orchestrators/OrchestratorResources.ts";
import * as Vms from "../vm/VirtualMachineService.ts";
import { revokeAgentDeviceLauncher } from "./AgentDeviceShim.ts";
import { simulatorRegistration } from "./LocalDeviceHost.ts";
import * as TestSimulators from "./TestSimulators.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import { NodeRuntimeUnavailableError } from "@t3tools/shared/nodeRuntime";

import * as DeviceService from "./DeviceService.ts";
import { agentDeviceSession, releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";

const decodeRegistryEntries = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(Schema.Unknown) })),
);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const pngChunk = (type: string, length: number) => {
  const chunk = new Uint8Array(12 + length);
  new DataView(chunk.buffer).setUint32(0, length);
  chunk.set(new TextEncoder().encode(type), 4);
  return chunk;
};
const minimalPng = Uint8Array.from([
  137,
  80,
  78,
  71,
  13,
  10,
  26,
  10,
  ...pngChunk("IHDR", 13),
  ...pngChunk("IEND", 0),
]);

describe("local simulator screenshot recovery", () => {
  const simulator = {
    id: DeviceId.make("11111111-1111-4111-8111-111111111111"),
    name: "Test simulator",
    platform: "ios",
    version: "iOS 27.2",
    physical: false,
    booted: true,
  } satisfies DeviceHost.HostDevice;

  const capture = (
    http: HttpClient.HttpClient,
    run: DeviceHost.DeviceHostReady["run"],
    hostId = LOCAL_DEVICE_HOST_ID,
  ) =>
    makeDeviceHubOperations({
      hostId,
      origin: "http://device.test",
      http,
      run,
      platformAvailable: () => Effect.succeed(true),
    }).screenshot;

  const rejected = (status: number) =>
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("private response", { status })),
      ),
    );

  it.effect(
    "recaptures the requested simulator after each hub failure without reusing frames",
    () =>
      Effect.gen(function* () {
        const other = { ...simulator, id: DeviceId.make("22222222-2222-4222-8222-222222222222") };
        let frame = 0;
        const screenshot = capture(rejected(500), (command, args) => {
          expect(command).toBe("sh");
          expect(args[1]).toContain('simctl io "$1" screenshot');
          const png = Buffer.from(minimalPng);
          png[19] = args.at(-1) === simulator.id ? 1 : 2;
          png[23] = ++frame;
          return Effect.succeed({ code: 0, stdout: png.toString("base64"), stderr: "" });
        });
        for (const [device, width, height] of [
          [simulator, 1, 1],
          [other, 2, 2],
          [simulator, 1, 3],
        ] as const) {
          const png = yield* screenshot(device);
          expect([png[19], png[23]]).toEqual([width, height]);
        }
      }),
  );

  it.effect("preserves the hub rejection and logs only safe diagnostics if recovery fails", () => {
    const messages: unknown[] = [];
    return Effect.gen(function* () {
      const screenshot = capture(rejected(500), () =>
        Effect.succeed({ code: 1, stdout: "private image", stderr: "private error" }),
      );
      const error = yield* Effect.flip(screenshot(simulator));
      expect(error.reason).toBe("hub_rejected");
      expect(error.cause).toMatchObject({
        reason: { _tag: "StatusCodeError", response: { status: 500 } },
      });
      expect(messages).toEqual([
        [
          "Device hub screenshot failed",
          { stage: "http", status: 500, timeout: false, elapsedMs: 0 },
        ],
        [
          "Simulator screenshot recovery failed",
          { stage: "command", timeout: false, elapsedMs: 0 },
        ],
      ]);
    }).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make(({ message }) => {
              messages.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
  });

  it.effect("never bypasses a client rejection or resolves a generic booted selector", () =>
    Effect.gen(function* () {
      const unexpected = () => Effect.die("unexpected direct capture");
      yield* Effect.flip(capture(rejected(403), unexpected)(simulator));
      yield* Effect.flip(
        capture(rejected(500), unexpected, DeviceHostId.make("remote"))(simulator),
      );
      yield* Effect.flip(
        capture(rejected(500), unexpected)({ ...simulator, id: DeviceId.make("booted") }),
      );
    }),
  );

  it.effect("keeps the body read failure when a direct capture returns a partial image", () =>
    Effect.gen(function* () {
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error("private body error"));
                },
              }),
            ),
          ),
        ),
      );
      let attempts = 0;
      const screenshot = capture(http, () => {
        attempts++;
        return Effect.succeed({
          code: 0,
          stdout: Buffer.from(minimalPng.slice(0, -1)).toString("base64"),
          stderr: "",
        });
      });
      const error = yield* Effect.flip(screenshot(simulator));
      expect(attempts).toBe(1);
      expect(error.reason).toBe("request_failed");
      expect(error.cause).toMatchObject({ reason: { response: { status: 200 } } });
    }),
  );

  it.effect("interrupts stalled hub and fallback work inside one screenshot deadline", () =>
    Effect.gen(function* () {
      const stopped: string[] = [];
      const stall = (stage: string) =>
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              stopped.push(stage);
            }),
          ),
        );
      const screenshot = capture(
        HttpClient.make(() => stall("hub")),
        () => stall("command"),
      );
      const fiber = yield* Effect.forkChild(Effect.flip(screenshot(simulator)));
      yield* TestClock.adjust("20 seconds");
      expect(stopped).toEqual(["hub", "command"]);
      expect((yield* Fiber.join(fiber)).reason).toBe("request_failed");
    }),
  );

  it.effect("cancelling an in-flight hub request never starts recovery", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let attempts = 0;
      const screenshot = capture(
        HttpClient.make(() =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ),
        () => {
          attempts++;
          return Effect.never;
        },
      );
      const fiber = yield* Effect.forkChild(screenshot(simulator));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(attempts).toBe(0);
    }),
  );
});

it.effect.each([LOCAL_DEVICE_HOST_ID, "remote"])(
  "lists never-booted iOS devices by UDID without waking them or merging matching names on %s",
  (hostId) =>
    Effect.gen(function* () {
      const known = {
        id: "11111111-1111-4111-8111-111111111111",
        name: "iPhone",
        version: "iOS 27.2",
        platform: "ios",
        booted: true,
        physical: false,
      };
      const cold = { ...known, id: "22222222-2222-4222-8222-222222222222", booted: false };
      const dataPath = `/synthetic/${known.id}/data`;
      const inventory = {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
          { udid: known.id, name: known.name, state: "Booted", isAvailable: true, dataPath },
          { udid: cold.id, name: cold.name, state: "Shutdown", isAvailable: true },
          {
            udid: "33333333-3333-4333-8333-333333333333",
            name: "old",
            state: "Shutdown",
            isAvailable: false,
          },
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-27-2": [
          {
            udid: "44444444-4444-4444-8444-444444444444",
            name: "watch",
            state: "Shutdown",
            isAvailable: true,
          },
        ],
      };
      let failed = false;
      let hubFailed = false;
      const operations = makeDeviceHubOperations({
        hostId,
        origin: "http://device.test",
        http: HttpClient.make((request) => {
          expect(request.url).toBe("http://device.test/api/devices");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                hubFailed
                  ? { simulators: [], emulators: [], errors: [{ message: simctlMessage }] }
                  : { simulators: [known], emulators: [] },
              ),
            ),
          );
        }),
        platformAvailable: (platform) => Effect.succeed(platform === "ios"),
        run: (command, args) => {
          expect(command).toBe("xcrun");
          if (args[0] === "devicectl") return Effect.succeed({ code: 1, stdout: "", stderr: "" });
          expect(args).toEqual(["simctl", "list", "devices", "available", "--json"]);
          return Effect.succeed({
            code: failed ? 1 : 0,
            stdout: JSON.stringify({ devices: inventory }),
            stderr: "** WARNING: connection is not using a post-quantum key exchange algorithm.",
          });
        },
      });
      const listed = yield* operations.list;
      expect(listed.devices).toEqual([known, cold]);
      expect(listed.iosSimulatorDataPaths?.get(known.id)).toBe(
        hostId === LOCAL_DEVICE_HOST_ID ? dataPath : undefined,
      );
      hubFailed = true;
      expect(yield* operations.list).toMatchObject({
        devices: [known, cold],
        iosDiscoveryIncomplete: true,
      });
      hubFailed = false;
      failed = true;
      expect(yield* operations.list).toMatchObject({
        devices: [known],
        iosDiscoveryIncomplete: true,
        detail: expect.stringContaining("incomplete"),
      });
    }),
);

it.effect.each([true, false])(
  "discovers physical iOS devices when screenshot support is present (supported: %s)",
  (captureSupported) =>
    Effect.gen(function* () {
      const simulator = {
        id: "simulator-id",
        name: "iPhone Duo",
        platform: "ios",
        version: "iOS 27.1",
        booted: true,
        physical: false,
      };
      const hardware = (udid: string, platform: string, reality: string, tunnelState: string) => ({
        hardwareProperties: { udid, platform, reality },
        connectionProperties: { pairingState: "paired", tunnelState },
        deviceProperties: { name: "Work iPhone Duo", osVersionNumber: "27.3" },
      });
      const idle = {
        ...hardware("idle-id", "iOS", "physical", "disconnected"),
        connectionProperties: {
          pairingState: "paired",
          tunnelState: "disconnected",
          transportType: "localNetwork",
        },
      };
      const probes: string[] = [];
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ simulators: [simulator], emulators: [] }),
            ),
          ),
        ),
        run: (command, args) => {
          expect(command).toBe("xcrun");
          if (args[0] === "simctl")
            return Effect.succeed({ code: 0, stdout: '{"devices":{}}', stderr: "" });
          if (args[1] === "device") {
            expect(args.slice(2, 5)).toEqual(["info", "lockState", "--device"]);
            probes.push(args[5]!);
            return Effect.succeed({ code: probes.length === 1 ? 1 : 0, stdout: "", stderr: "" });
          }
          if (args[1] === "help") {
            expect(args.slice(2)).toEqual(["device", "capture", "screenshot"]);
            return Effect.succeed({
              code: 0,
              stdout: captureSupported
                ? "USAGE: devicectl device capture screenshot --device <uuid>"
                : "USAGE: devicectl device [--help] <subcommand>",
              stderr: "",
            });
          }
          expect(args.slice(0, 3)).toEqual(["devicectl", "list", "devices"]);
          return Effect.succeed({
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              result: {
                devices: [
                  hardware("hardware-id", "iOS", "physical", "connected"),
                  idle,
                  {
                    ...hardware("unpaired-id", "iOS", "physical", "disconnected"),
                    connectionProperties: {
                      ...idle.connectionProperties,
                      pairingState: "unpaired",
                    },
                  },
                  hardware("no-transport-id", "iOS", "physical", "disconnected"),
                  hardware("offline-id", "iOS", "physical", "unavailable"),
                  hardware(simulator.id, "iOS", "simulated", "connected"),
                  hardware("watch-id", "watchOS", "physical", "connected"),
                ],
              },
            }),
          });
        },
        platformAvailable: (platform) => Effect.succeed(platform === "ios"),
      });
      const { devices } = yield* operations.list;
      expect(probes).toEqual([]);
      if (!captureSupported) {
        expect(devices).toEqual([simulator]);
        return;
      }
      const phone = {
        name: "Work iPhone Duo",
        platform: "ios",
        version: "iOS 27.3",
        booted: true,
        physical: true,
        previewMode: "screenshot",
      };
      expect(devices).toEqual([
        simulator,
        { ...phone, id: "hardware-id" },
        { ...phone, id: "idle-id" },
      ]);
      const failure = yield* Effect.flip(operations.attach(devices[2]!));
      expect(failure.reason).toBe("ios_unreachable");
      expect(probes).toEqual(["idle-id"]);
      yield* operations.attach(devices[2]!);
      yield* operations.attach(devices[1]!);
      expect(probes).toEqual(["idle-id", "idle-id", "hardware-id"]);
    }),
);

// regression: #30629 hosts with only Platform-Tools listed no connected phones
it.effect.each([{ emulatorTooling: false, adbFails: false }])(
  "lists adb-attached physical devices when the hub cannot run avdmanager (emulator tooling: $emulatorTooling, adb fails: $adbFails)",
  ({ emulatorTooling, adbFails }) =>
    Effect.gen(function* () {
      // expo-device-hub returns no Android devices at all once `avdmanager list avd` fails.
      const commands: Array<string> = [];
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                simulators: [],
                emulators: [],
                errors: [
                  {
                    id: "avd",
                    message: "[android-utils] Failed to run `avdmanager list avd`:",
                    error:
                      "Error: Command failed: avdmanager list avd\nThe operation couldn’t be completed. Unable to locate a Java Runtime.",
                  },
                ],
              }),
            ),
          ),
        ),
        run: (command, args) =>
          Effect.sync(() => {
            commands.push(command);
            return command === "adb" && args.includes("devices")
              ? {
                  code: adbFails ? 1 : 0,
                  stdout:
                    "List of devices attached\nR52T10ABCDE            device usb:1-1 product:gts9wifi model:SM_X710 device:gts9wifi transport_id:1\n\n",
                  stderr: "",
                }
              : command === "adb" && args.includes("getprop")
                ? {
                    code: 0,
                    stdout:
                      "[ro.product.manufacturer]: [samsung]\n[ro.product.model]: [SM-X710]\n[ro.build.version.release]: [15]\n",
                    stderr: "",
                  }
                : { code: 0, stdout: "", stderr: "" };
          }),
        platformAvailable: (platform) => Effect.succeed(platform === "android"),
        avdsAvailable: Effect.succeed(emulatorTooling),
      });
      const listed = yield* operations.list;
      expect(commands.includes("emulator")).toBe(emulatorTooling);
      if (adbFails) {
        expect(listed.devices).toEqual([]);
        expect(listed.androidDiscoveryIncomplete).toBe(true);
        expect(listed.detail).toBe("Could not list Android devices (adb devices -l).");
        return;
      }
      expect(listed.devices).toContainEqual(
        expect.objectContaining({
          id: "R52T10ABCDE",
          platform: "android",
          booted: true,
          physical: true,
        }),
      );
      // Without emulator tooling, the failed avdmanager probe is noise.
      if (!emulatorTooling) expect(listed.detail).toBeUndefined();
    }),
);

const fixture = Effect.fn("fixture")(function* (
  onBoot: Effect.Effect<void> = Effect.void,
  bootError?:
    | string
    | { error?: string; serial?: string; errors?: Array<{ message: string; error?: string }> },
  failListAfterShutdown = false,
  runtimeFailure?:
    | NodeRuntimeUnavailableError
    | DeviceHost.DeviceHostError
    | DeviceHost.AgentDeviceStartError,
  inspectError = false,
  installTool?: Parameters<typeof DeviceService.makeWithHosts>[3],
  options: {
    readonly endsDevices?: boolean;
    readonly routesStreams?: boolean;
    readonly onClose?: Effect.Effect<"ok" | "missing" | "reject" | "http_error" | "malformed">;
    readonly launchers?: DeviceService.AgentDeviceLaunchers;
    readonly onAttach?: Effect.Effect<Response>;
    readonly helper?: Effect.Effect<Response>;
    readonly onPlatformAvailability?: Effect.Effect<void>;
  } = {},
) {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.provide(ServerSettings.layerTest()),
  );
  const starts: string[] = [];
  const agentStarts: string[] = [];
  const agentStops: string[] = [];
  const requests: string[] = [];
  const closedSessions: unknown[] = [];
  const devices: Array<Omit<DeviceSummary, "hostId">> = [];
  const discoveryErrors = yield* Ref.make<Array<{ message: string; error?: string }>>([]);
  const androidAvailable = yield* Ref.make(true);
  const iosAvailable = yield* Ref.make(true);
  const encoderResult = yield* Ref.make({ code: 0, stdout: " V....D libx264", stderr: "" });
  const screenshotBody = yield* Ref.make(minimalPng);
  const listing = {
    hangs: false,
    requested: yield* Deferred.make<void>(),
    afterNextResult: undefined as Effect.Effect<void> | undefined,
  };
  let booted = false;
  let shutDown = false;
  const connection = {
    online: true,
    kind: "local" as "local" | "ssh",
    failShutdown: false,
    shutdownDelay: undefined as Duration.Input | undefined,
    adbDevices: undefined as { code: number; stdout: string; stderr: string } | undefined,
  };
  const shutdownRequested = yield* Deferred.make<void>();
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (request.url === "http://agent.test/rpc") {
        if (request.body._tag !== "Uint8Array") throw new Error("Missing close body");
        const body = decodeJson(new TextDecoder().decode(request.body.body));
        closedSessions.push(body);
        expect(request.headers.authorization).toBe("Bearer test");
        const outcome = yield* options.onClose ?? Effect.succeed("ok");
        return HttpClientResponse.fromWeb(
          request,
          outcome === "missing"
            ? Response.json(
                {
                  error: {
                    code: -32000,
                    message: "No active session",
                    data: { code: "SESSION_NOT_FOUND" },
                  },
                },
                { status: 404 },
              )
            : outcome === "http_error"
              ? new Response("Offline", { status: 503 })
              : outcome === "malformed"
                ? new Response("not JSON")
                : Response.json(
                    outcome === "ok"
                      ? { result: { ok: true } }
                      : { error: { code: -32000, message: "offline" } },
                  ),
        );
      }
      if (request.url.includes("/api/screenshot")) {
        return HttpClientResponse.fromWeb(request, new Response(yield* Ref.get(screenshotBody)));
      }
      if (request.url.endsWith("/shutdown")) {
        yield* Deferred.succeed(shutdownRequested, undefined);
        if (connection.shutdownDelay !== undefined) yield* Effect.sleep(connection.shutdownDelay);
        if (connection.failShutdown)
          return HttpClientResponse.fromWeb(request, Response.json({ ok: false }));
        shutDown = true;
        booted = false;
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      if (shutDown && failListAfterShutdown) {
        return HttpClientResponse.fromWeb(request, new Response("Discovery busy", { status: 503 }));
      }
      if (request.url.endsWith("/boot")) {
        yield* onBoot;
        booted = true;
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            bootError
              ? { ok: false, ...(typeof bootError === "string" ? { error: bootError } : bootError) }
              : { ok: true, serial: "emulator-5554" },
          ),
        );
      }
      if (request.url.includes("/vendor/serve-sim/api?device=") && options.helper) {
        return HttpClientResponse.fromWeb(request, yield* options.helper);
      }
      if (request.url.endsWith("/grid/api/start")) {
        if (options.onAttach) return HttpClientResponse.fromWeb(request, yield* options.onAttach);
        return devices.some((device) => device.platform === "ios")
          ? HttpClientResponse.fromWeb(request, Response.json({ ok: true }))
          : HttpClientResponse.fromWeb(request, Response.json({ ok: false }, { status: 500 }));
      }
      if (request.url.includes("/vendor/serve-emu/health")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ ok: true, status: "streaming" }),
        );
      }
      if (listing.hangs) {
        return yield* Deferred.succeed(listing.requested, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          errors: yield* Ref.get(discoveryErrors),
          simulators: devices.filter((device) => device.platform === "ios"),
          emulators: [
            ...devices.filter((device) => device.platform === "android"),
            ...(booted
              ? [
                  {
                    id: "emulator-5554",
                    name: "Pixel_API_35",
                    platform: "android",
                    version: "Android 15",
                    booted: true,
                    physical: false,
                  },
                ]
              : []),
          ],
        }),
      );
    }),
  );
  const run = (command: string, args: ReadonlyArray<string>) =>
    args[0] === "simctl"
      ? Effect.succeed({ code: 0, stdout: '{"devices":{}}', stderr: "" })
      : command === "emulator"
        ? Effect.succeed({ code: 0, stdout: "Pixel_API_35\n", stderr: "" })
        : command === "adb" && args.join(" ") === "devices"
          ? Effect.sync(
              () =>
                connection.adbDevices ?? {
                  code: 0,
                  stdout: `List of devices attached\n${booted ? "emulator-5554\tdevice\n" : ""}`,
                  stderr: "",
                },
            )
          : command === "adb" && args.includes("sys.boot_completed")
            ? Effect.succeed({ code: 0, stdout: "1\n", stderr: "" })
            : Ref.get(encoderResult);
  const hubDevices = makeDeviceHubOperations({
    ...(options.helper ? { localHubPid: 123 } : {}),
    hostId: LOCAL_DEVICE_HOST_ID,
    origin: "http://device.test",
    http,
    run,
    platformAvailable: (platform) => Ref.get(platform === "ios" ? iosAvailable : androidAvailable),
  });
  const ready: DeviceHost.DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://device.test" },
    devices: {
      ...hubDevices,
      list: hubDevices.list.pipe(
        Effect.tap(() => {
          const afterResult = listing.afterNextResult;
          listing.afterNextResult = undefined;
          return afterResult ?? Effect.void;
        }),
      ),
      ...(options.endsDevices ? { endsDevices: true } : {}),
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run,
    ...(options.routesStreams ? { upstream: () => Effect.succeed(null) } : {}),
  };
  const host: DeviceHost.DeviceHost["Service"] = {
    ...(inspectError
      ? {
          inspect: Effect.fail(
            new DeviceHost.DeviceHostError({
              hostId: LOCAL_DEVICE_HOST_ID,
              step: "probe",
              cause: new Error("offline"),
            }),
          ),
        }
      : {}),
    id: LOCAL_DEVICE_HOST_ID,
    label: "This machine",
    summary: Effect.sync(() => ({
      id: LOCAL_DEVICE_HOST_ID,
      kind: connection.kind,
      label: "Test server",
      platforms: [
        { platform: "android", available: true },
        { platform: "ios", available: true },
      ],
      hubInstalled: true,
      agentDeviceInstalled: false,
    })),
    platformAvailability: (platform) =>
      (options.onPlatformAvailability ?? Effect.void).pipe(
        Effect.as({ platform, available: true }),
      ),
    ensureReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure && runtimeFailure._tag !== "AgentDeviceStartError")
          return yield* runtimeFailure;
        starts.push("start");
        yield* onPhase("installing", "Updating device hub from 0.9.0 to 0.10.1…");
        return ready;
      }),
    ensureAgentReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure) return yield* runtimeFailure;
        agentStarts.push("start");
        yield* onPhase("starting");
        return {
          ...ready,
          agentDevice: { baseUrl: "http://agent.test", token: "test", entryPath: "/agent" },
        };
      }),
    current: Effect.sync(() =>
      connection.online
        ? {
            ...ready,
            ...(agentStarts.length > agentStops.length
              ? {
                  releaseAgentSession: releaseAgentDeviceSession(http, {
                    baseUrl: "http://agent.test",
                    token: "test",
                  }),
                }
              : {}),
          }
        : null,
    ),
    stopAgent: Effect.sync(() => {
      agentStops.push("stop");
    }),
    stop: Effect.sync(() => {
      starts.push("stop");
    }),
  };
  const service = yield* DeviceService.makeWithHosts(
    new Map([[host.id, host]]),
    undefined,
    () => Effect.succeed("/host.json"),
    installTool,
    options.launchers,
  ).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.provideService(DeviceHost.DeviceHost, host),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
  );
  // The host ending a device on its own, as Expo does at a session's limits.
  const endDevice = () => {
    booted = false;
  };
  return {
    service,
    host,
    starts,
    agentStarts,
    agentStops,
    requests,
    settings,
    closedSessions,
    connection,
    devices,
    encoderResult,
    screenshotBody,
    discoveryErrors,
    androidAvailable,
    iosAvailable,
    listing,
    endDevice,
    shutdownRequested,
  };
});

describe("device setup consent", () => {
  it.effect("stops helpers started before the settings notification arrives", () =>
    Effect.gen(function* () {
      const { service, settings, starts, agentStops } = yield* fixture();
      yield* settings.updateSettings({ enableDeviceSupport: true });
      yield* service.readiness();
      yield* service.configure({ enabled: false });
      expect(starts).toEqual(["start", "stop"]);

      yield* service.configure({ enabled: true });
      yield* settings.updateSettings({ enableAgentDeviceAccess: true });
      expect(yield* service.agentReadinessIfSupported()).not.toBeNull();
      yield* service.configure({ agentAccessEnabled: false });
      expect(agentStops).toEqual(["stop"]);
    }),
  );

  it.effect("applies direct settings changes to the running service", () =>
    Effect.gen(function* () {
      const { service, settings, starts, agentStops } = yield* fixture();
      yield* settings.updateSettings({
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
        deviceOnboardingCompleted: true,
      });
      const enabled = yield* service.list;
      expect(enabled.agentAccessEnabled).toBe(true);
      expect(enabled.onboardingCompleted).toBe(true);
      yield* settings.updateSettings({ enableAgentDeviceAccess: false });
      expect((yield* service.list).agentAccessEnabled).toBe(false);
      expect(agentStops).toEqual(["stop"]);
      yield* settings.updateSettings({ enableDeviceSupport: false });
      expect(yield* service.list).toMatchObject({
        hostStatus: "disabled",
        devices: [],
        sessions: [],
      });
      expect(starts.at(-1)).toBe("stop");
    }),
  );
  it.effect("listing and provider startup do not start helpers before consent", () =>
    Effect.gen(function* () {
      const { service, starts, requests } = yield* fixture();
      expect((yield* service.list).hostStatus).toBe("disabled");
      expect(yield* service.readinessIfSupported()).toBeNull();
      const readiness = yield* service.readiness().pipe(Effect.result);
      expect(readiness._tag).toBe("Failure");
      expect(starts).toEqual([]);
      expect(requests).toEqual([]);
    }),
  );

  it.effect(
    "explicit setup discovers never-booted AVDs; disabling stops helpers and blocks agents",
    () =>
      Effect.gen(function* () {
        const { service, starts, settings } = yield* fixture();
        const state = yield* service.configure({ enabled: true });
        expect((yield* settings.getSettings).enableDeviceSupport).toBe(true);
        expect(state.devices.map((device) => [device.id, device.booted])).toEqual([
          ["Pixel_API_35", false],
        ]);
        expect(starts).toEqual(["start"]);
        const disabled = yield* service.configure({ enabled: false });
        expect(disabled.hostStatus).toBe("disabled");
        expect(disabled.devices).toEqual([]);
        expect((yield* settings.getSettings).enableDeviceSupport).toBe(false);
        expect(yield* service.readinessIfSupported()).toBeNull();
        expect(starts).toEqual(["start", "stop"]);
      }),
  );

  it.effect("interrupts stalled local discovery and refreshes stale devices on direct open", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let stalled = false;
      const { service, devices } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        {
          onPlatformAvailability: Effect.suspend(() =>
            stalled
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          ),
        },
      );
      devices.push({
        id: DeviceId.make("sim"),
        name: "iPhone",
        version: "27",
        platform: "ios",
        physical: false,
        booted: true,
      });
      yield* service.configure({ enabled: true });
      stalled = true;
      const listing = yield* Effect.forkChild(service.list);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("15 seconds");
      const failed = yield* Fiber.join(listing);
      expect(failed.hostStatuses.local).toMatchObject({
        status: "failed",
        detail: expect.stringContaining("timed out"),
      });
      expect(failed.devices.find((device) => device.id === "sim")?.stale).toBe(true);
      stalled = false;
      yield* service.open({
        threadId: ThreadId.make("recover"),
        deviceId: DeviceId.make("sim"),
        platform: "ios",
      });
      const recovered = yield* service.state;
      expect(recovered.hostStatuses.local?.status).toBe("ready");
      expect(recovered.devices.some((device) => device.id === "sim")).toBe(true);
    }),
  );

  it.effect("a stalled inventory cannot mark a newer successful listing stale", () =>
    Effect.gen(function* () {
      const { service, listing } = yield* fixture();
      yield* service.configure({ enabled: true });
      const entered = yield* Deferred.make<void>();
      listing.afterNextResult = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
      );
      const first = yield* Effect.forkChild(service.list);
      yield* Deferred.await(entered);
      const latest = yield* service.list;
      yield* TestClock.adjust("60 seconds");
      const recovered = yield* Fiber.join(first);
      expect(recovered.hostStatuses.local?.status).toBe("ready");
      expect(recovered.revision).toBe(latest.revision);
      expect(yield* service.locateDevice({ deviceId: DeviceId.make("absent") })).toEqual(
        Option.none(),
      );
    }),
  );

  it.effect("reconciles a stalled simulator attach only with the current hub and device", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const retryEntered = yield* Deferred.make<void>();
      let canceled = 0;
      let helper = { pid: 999, device: "sim" };
      let attempt = 0;
      const { service, devices } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        {
          helper: Effect.sync(() => Response.json(helper)),
          onAttach: Effect.suspend(() => {
            attempt++;
            if (attempt === 2) return Effect.succeed(new Response(null, { status: 503 }));
            if (attempt === 3) return Effect.succeed(Response.json({ ok: false }));
            return Deferred.succeed(attempt === 1 ? entered : retryEntered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  canceled++;
                }),
              ),
            );
          }),
        },
      );
      devices.push({
        id: DeviceId.make("sim"),
        name: "iPhone",
        version: "27",
        platform: "ios",
        physical: false,
        booted: true,
      });
      yield* service.configure({ enabled: true });
      const open = service.open({
        threadId: ThreadId.make("attach"),
        deviceId: "sim",
        platform: "ios",
      });
      const stalled = yield* Effect.forkChild(open.pipe(Effect.flip));
      yield* Deferred.await(entered);
      yield* TestClock.adjust("45 seconds");
      expect(yield* Fiber.join(stalled)).toMatchObject({
        operation: "attach stream",
        timeoutMs: 45000,
      });
      expect(canceled).toBe(1);
      helper = { pid: 123, device: "other" };
      expect((yield* Effect.flip(open)).message).toContain("HTTP 503");
      expect(yield* Effect.flip(open)).toMatchObject({ reason: "hub_rejected" });
      expect((yield* service.state).sessions).toEqual([]);
      const recovered = yield* Effect.forkChild(open);
      yield* Deferred.await(retryEntered);
      helper = { pid: 123, device: "sim" };
      yield* TestClock.adjust("45 seconds");
      expect((yield* Fiber.join(recovered)).deviceId).toBe("sim");
      yield* open;
      expect(attempt).toBe(4);
      expect(canceled).toBe(2);
      expect((yield* service.state).sessions).toHaveLength(1);
    }),
  );

  it.effect("boots a stopped Android AVD and uses its emulator serial without duplicating it", () =>
    Effect.gen(function* () {
      const { service, listing, requests } = yield* fixture();
      yield* service.configure({ enabled: true });
      const oldListingReady = yield* Deferred.make<void>();
      const releaseOldListing = yield* Deferred.make<void>();
      listing.afterNextResult = Deferred.succeed(oldListingReady, undefined).pipe(
        Effect.andThen(Deferred.await(releaseOldListing)),
      );
      const oldList = yield* Effect.forkChild(service.list);
      yield* Deferred.await(oldListingReady);
      const session = yield* service.open({
        threadId: ThreadId.make("thread-1"),
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      expect(session.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
      yield* Deferred.succeed(releaseOldListing, undefined);
      yield* Fiber.join(oldList);
      const state = yield* service.state;
      expect(state.devices.map((device) => device.id)).toEqual(["emulator-5554"]);
      expect(state.bootingDevices).toEqual([]);
    }),
  );

  it.effect("opens a listed simulator without listing again and names one that is gone", () =>
    Effect.gen(function* () {
      const { service, devices, listing, requests } = yield* fixture();
      const simulator = {
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: false,
        physical: false,
      } as const;
      devices.push(simulator);
      yield* service.configure({ enabled: true });
      const oldListingReady = yield* Deferred.make<void>();
      const releaseOldListing = yield* Deferred.make<void>();
      listing.afterNextResult = Deferred.succeed(oldListingReady, undefined).pipe(
        Effect.andThen(Deferred.await(releaseOldListing)),
      );
      const oldList = yield* Effect.forkChild(service.list);
      yield* Deferred.await(oldListingReady);
      requests.length = 0;
      const open = service.open({
        threadId: ThreadId.make("listed-simulator"),
        deviceId: simulator.id,
        platform: "ios",
      });
      yield* open;
      expect(requests.map((url) => new URL(url).pathname)).toEqual([
        "/api/devices/boot",
        "/vendor/serve-sim/grid/api/start",
      ]);
      // The listing under way saw the simulator off.
      yield* Deferred.succeed(releaseOldListing, undefined);
      yield* Fiber.join(oldList);
      expect(
        (yield* service.state).devices.find((device) => device.id === simulator.id)?.booted,
      ).toBe(true);

      devices.length = 0;
      expect((yield* open.pipe(Effect.flip))._tag).toBe("DeviceNotFoundError");
    }),
  );

  it.effect("blocks only emulator video until ffmpeg is usable, then allows retry", () =>
    Effect.gen(function* () {
      const { service, requests, devices, encoderResult } = yield* fixture();
      devices.push(
        {
          id: DeviceId.make("physical-android"),
          name: "Pixel",
          platform: "android",
          version: "Android 15",
          booted: true,
          physical: true,
        },
        {
          id: DeviceId.make("ios-simulator"),
          name: "iPhone",
          platform: "ios",
          version: "iOS 18",
          booted: true,
          physical: false,
        },
      );
      yield* Ref.set(encoderResult, { code: 127, stdout: "", stderr: "spawn ffmpeg ENOENT" });
      const state = yield* service.configure({ enabled: true });
      expect(state.devices.map((device) => device.id)).toEqual([
        "ios-simulator",
        "physical-android",
        "Pixel_API_35",
      ]);
      const threadId = ThreadId.make("emulator-video-readiness");
      const physical = yield* service.open({
        threadId,
        deviceId: "physical-android",
        platform: "android",
      });
      const ios = yield* service.open({ threadId, deviceId: "ios-simulator", platform: "ios" });
      expect(physical.deviceId).toBe("physical-android");
      expect(ios.deviceId).toBe("ios-simulator");

      const openEmulator = service.open({
        threadId,
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      const missing = yield* openEmulator.pipe(Effect.flip);
      expect(missing.message).toMatch(/ffmpeg/i);
      expect(missing.message).toMatch(/emulator/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);
      expect((yield* service.state).bootingDevices ?? []).toEqual([]);

      yield* Ref.set(encoderResult, { code: 1, stdout: "", stderr: "cannot execute ffmpeg" });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/ffmpeg/i);
      yield* Ref.set(encoderResult, {
        code: 0,
        stdout: " V....D libx264rgb   libx264 H.264 / AVC RGB (codec h264)",
        stderr: "",
      });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/libx264/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);

      devices.push({
        id: DeviceId.make("emulator-5556"),
        name: "Already_booted",
        platform: "android",
        version: "Android 15",
        booted: true,
        physical: false,
      });
      expect(
        (yield* service
          .open({ threadId, deviceId: "emulator-5556", platform: "android" })
          .pipe(Effect.flip)).message,
      ).toMatch(/libx264/i);

      yield* Ref.set(encoderResult, { code: 0, stdout: " V....D libx264", stderr: "" });
      const emulator = yield* openEmulator;
      expect(emulator.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
    }),
  );

  it.effect("installs agent support only after the separate agent permission", () =>
    Effect.gen(function* () {
      const { service, agentStarts, agentStops, settings } = yield* fixture();
      yield* service.configure({ enabled: true });
      expect(agentStarts).toEqual([]);
      expect(yield* service.agentReadinessIfSupported()).toBeNull();

      yield* service.configure({ agentAccessEnabled: true });
      expect(agentStarts).toEqual(["start"]);
      expect((yield* settings.getSettings).enableAgentDeviceAccess).toBe(true);
      expect((yield* service.state).agentAccessEnabled).toBe(true);

      yield* service.configure({ agentAccessEnabled: false, onboardingCompleted: true });
      expect(agentStops).toEqual(["stop"]);
      expect((yield* service.state).onboardingCompleted).toBe(true);
      expect((yield* settings.getSettings).deviceOnboardingCompleted).toBe(true);
    }),
  );
});

const layerProjections = ProjectionStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layer),
);
const projectionsWith = (overrides: Partial<ProjectionStore.ProjectionStoreV2["Service"]>) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
      ProjectionStore.ProjectionStoreV2.of({ ...real, ...overrides }),
    ),
  ).pipe(Layer.provide(layerProjections));
// A host that cannot run VMs, so the real service never reaches one.
const layerVirtualMachines = Vms.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
);
// File handles keep private state, so the original must stay the receiver.
const withSync = (handle: FileSystem.File, sync: FileSystem.File["sync"]): FileSystem.File =>
  new Proxy(handle, {
    get: (target, key) => (key === "sync" ? sync : Reflect.get(target, key, target)),
  });

const layerSecretResolver = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

it.effect.each([
  {
    case: "keeps it on a host that can miss a device for one listing",
    endsDevices: false,
    kept: 1,
  },
])("when a host stops listing a session's device, $case", ({ endsDevices, kept }) =>
  Effect.gen(function* () {
    const { service, endDevice } = yield* fixture(
      Effect.void,
      undefined,
      false,
      undefined,
      false,
      undefined,
      { endsDevices },
    );
    yield* service.configure({ enabled: true });
    const threadId = ThreadId.make("ended-by-host");
    yield* service.open({ threadId, deviceId: "Pixel_API_35", platform: "android" });
    expect((yield* service.state).sessions.map((session) => session.deviceId)).toEqual([
      "emulator-5554",
    ]);
    endDevice();
    yield* service.list;
    expect((yield* service.state).sessions).toHaveLength(kept);
  }),
);

describe("device discovery after server restart", () => {
  it.effect("captures an explicit device before any client lists devices", () =>
    Effect.gen(function* () {
      const { service, settings, requests } = yield* fixture();
      yield* settings.updateSettings({ enableDeviceSupport: true });
      expect((yield* service.state).devices).toEqual([]);
      const capture = yield* service.screenshot({ deviceId: DeviceId.make("Pixel_API_35") });
      expect(capture.device.id).toBe("Pixel_API_35");
      expect(capture.png).toEqual(minimalPng);
      expect(requests.some((url) => url.endsWith("/api/devices"))).toBe(true);
    }),
  );
});

// The hub reports `error` as a util.inspect of Node's exec error.
const simctlMessage = "[apple-utils] Failed to run `xcrun simctl list devices --json`:";

it.effect(
  "keeps the last simulators while simctl cannot list them, and drops them once it can",
  () =>
    Effect.gen(function* () {
      const { service, devices, discoveryErrors } = yield* fixture();
      const simulator = {
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      } as const;
      devices.push(simulator, { ...simulator, id: DeviceId.make("pixel"), platform: "android" });
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      yield* service.agentReadinessIfSupported();
      devices.length = 0;
      yield* Ref.set(discoveryErrors, [{ message: simctlMessage }]);
      const failed = yield* service.list;
      expect(failed.devices.map((device) => device.id)).toEqual(["iphone", "Pixel_API_35"]);
      expect(failed.devices[0]?.stale).toBe(true);
      yield* Effect.flip(service.shutdown({ deviceId: simulator.id, platform: "ios" }));
      expect(failed.hostStatuses.local).toEqual({
        status: "ready",
        detail: simctlMessage,
        incompletePlatforms: ["ios"],
      });
      yield* service.agentReadinessIfSupported();
      expect((yield* service.state).hostStatuses.local).toEqual(failed.hostStatuses.local);
      yield* Ref.set(discoveryErrors, []);
      const recovered = yield* service.list;
      expect(recovered.devices.map((device) => device.id)).toEqual(["Pixel_API_35"]);
      expect(recovered.hostStatuses.local).toEqual({ status: "ready" });
    }),
);

it.effect.each([
  {
    ios: true,
    android: true,
    incompletePlatforms: ["ios", "android"],
    kept: ["iphone", "Pixel_API_35"],
  },
] as const)(
  "keeps the devices of listable platforms when the hub does not answer within 40 seconds (iOS: $ios, Android SDK: $android)",
  ({ ios, android, incompletePlatforms, kept }) =>
    Effect.gen(function* () {
      const { service, devices, listing, androidAvailable, iosAvailable } = yield* fixture();
      yield* Ref.set(androidAvailable, android);
      yield* Ref.set(iosAvailable, ios);
      devices.push({
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      });
      yield* service.configure({ enabled: true });
      listing.hangs = true;
      const listed = yield* service.list.pipe(Effect.forkScoped);
      yield* Deferred.await(listing.requested);
      yield* TestClock.adjust("40 seconds");
      const timedOut = yield* Fiber.join(listed);
      expect(timedOut.devices.map((device) => device.id)).toEqual(kept);
      expect(timedOut.hostStatuses.local).toEqual({
        status: "ready",
        detail: "The device hub did not answer within 40 seconds.",
        incompletePlatforms,
      });
      expect(
        yield* service.locateDevice({ deviceId: DeviceId.make("emulator-5562") }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "DeviceListFailedError", hosts: [{ id: LOCAL_DEVICE_HOST_ID }] });
    }),
);

it.effect.each([
  {
    diagnostic:
      "The emulator process exited with code 1.\nTry manually: emulator -avd Pixel_API_35",
    reason: "launch_failed",
    message: "could not start",
  },
] as const)("normalizes boot failure: $reason", ({ diagnostic, message }) =>
  Effect.gen(function* () {
    const { service } = yield* fixture(Effect.void, diagnostic);
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-failure"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(error.message).toContain(message);
    expect(error.message).toContain(diagnostic);
    expect((yield* service.state).bootingDevices).toEqual([]);
  }),
);

it.effect("stops the emulator its failed boot left running", () =>
  Effect.gen(function* () {
    // The hub reports this when its wait for adb fails while the emulator it spawned keeps running.
    const { service, requests } = yield* fixture(Effect.void, {
      error: "Failed while waiting for Pixel_API_35 to come online",
      serial: "emulator-5554",
      errors: [{ message: "[android-utils] Failed to run `avdmanager list avd`:" }],
    });
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-left-running"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(true);
  }),
);

it.effect.each(["shutdown", "close"] as const)(
  "%s releases iOS capture and the session's launcher so reopening uses a fresh session",
  (operation) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("11111111-1111-1111-1111-111111111111");
      const threadId = ThreadId.make("capture-recovery");
      let booted = true;
      let capture: number | null = null;
      let generation = 0;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators: [
                  {
                    id: deviceId,
                    name: "iPhone",
                    platform: "ios",
                    version: "26",
                    physical: false,
                    booted,
                  },
                ],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/start") capture ??= ++generation;
          else if (path === "/vendor/serve-sim/grid/api/shutdown") {
            if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
            expect(decodeJson(new TextDecoder().decode(request.body.body))).toEqual({
              udid: deviceId,
            });
            capture = null;
            booted = false;
          } else if (path === "/api/devices/shutdown") {
            // This route powers off without releasing serve-sim's cached capture.
            booted = false;
          } else if (path === "/api/devices/boot") booted = true;
          else throw new Error(`Unexpected hub path: ${path}`);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: true, id: deviceId }));
        }),
      );
      const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const launchers = new Set(["t3-from-a-previous-run"]);
      const released: Array<[string, boolean]> = [];
      // Whether the device was still on when each session was released.
      const releasedWhileBooted: Array<boolean> = [];
      let pauseBind: { entered: Deferred.Deferred<void>; proceed: Deferred.Deferred<void> } | null =
        null;
      const service = yield* DeviceService.makeWithHosts(
        new Map([[host.id, host]]),
        undefined,
        undefined,
        undefined,
        {
          bind: ({ session }) =>
            Effect.gen(function* () {
              if (pauseBind) {
                yield* Deferred.succeed(pauseBind.entered, undefined);
                yield* Deferred.await(pauseBind.proceed);
              }
              launchers.add(session);
              return session;
            }),
          prune: (live) =>
            Effect.sync(() => {
              for (const session of launchers) if (!live.has(session)) launchers.delete(session);
            }),
          // Records whether the launcher still existed, since its close runs through it.
          release: (launcher) =>
            Effect.sync(() => {
              released.push([launcher, launchers.has(launcher)]);
              releasedWhileBooted.push(booted);
            }),
        },
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(launchers).toEqual(new Set());
      const input = { threadId, deviceId, platform: "ios" as const };
      const other = { ...input, threadId: ThreadId.make("capture-recovery-other") };
      const target = (thread: ThreadId) => ({
        threadId: thread,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId,
      });
      const bind = Effect.fnUntraced(function* (open: typeof input) {
        yield* service.open(open);
        yield* service.agentLauncher({ ...target(open.threadId), targetArgs: [] });
        return yield* agentDeviceSession(open.threadId, LOCAL_DEVICE_HOST_ID, deviceId);
      }, Effect.provide(NodeCrypto.layer));
      const session = yield* bind(input);
      // A thread that only has the device in its panel has no agent-device session to claim it.
      yield* service.open(other);
      expect(yield* service.agentClaims(target(threadId))).toEqual([]);
      yield* bind(other);
      expect((yield* service.agentClaims(target(threadId))).map((claim) => claim.threadId)).toEqual(
        [other.threadId],
      );
      expect(capture).toBe(1);
      expect(launchers.size).toBe(2);
      if (operation === "shutdown") yield* service.shutdown(input);
      else yield* service.close({ threadId, deviceId, shutdown: true });
      expect(capture).toBeNull();
      expect((yield* service.state).sessions).toEqual([]);
      expect(launchers).toEqual(new Set());
      // Retiring a session ends its agent-device session too, which releases the device claim.
      // Powering the device off retires the other thread's session on it as well.
      const firstOther = yield* agentDeviceSession(
        other.threadId,
        LOCAL_DEVICE_HOST_ID,
        deviceId,
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(new Set(released.map(([launcher]) => launcher))).toEqual(
        new Set([session, firstOther]),
      );
      expect(released.every(([, existed]) => existed)).toBe(true);
      // agent-device can close the session's app only while the device is on.
      expect(releasedWhileBooted).toEqual([true, true]);
      // A device_open that was still preparing when the close landed.
      expect(yield* service.agentLauncher({ ...target(threadId), targetArgs: [] })).toEqual(
        Option.none(),
      );
      expect(launchers).toEqual(new Set());
      expect(yield* bind(input)).toBe(session);
      // Reopening the same device ends nothing.
      expect(released).toHaveLength(2);
      expect(capture).toBe(2);
      expect((yield* service.state).sessions).toHaveLength(1);
      const otherSession = yield* bind(other);
      yield* service.close({ threadId: other.threadId });
      expect(launchers).toEqual(new Set([session]));
      expect(released.slice(2)).toEqual([[otherSession, true]]);
      expect(otherSession).not.toBe(session);
      // A caller interrupted after retirement committed, while a bind holds the launcher lock.
      pauseBind = { entered: yield* Deferred.make<void>(), proceed: yield* Deferred.make<void>() };
      const binding = yield* Effect.forkChild(
        service.agentLauncher({ ...target(threadId), targetArgs: [] }),
      );
      yield* Deferred.await(pauseBind.entered);
      const updates = yield* service.subscribe;
      const retiring = yield* Effect.forkChild(
        operation === "shutdown" ? service.shutdown(input) : service.close({ threadId }),
      );
      expect((yield* PubSub.take(updates)).sessions).toEqual([]);
      yield* service.refreshHosts;
      expect((yield* service.state).sessions).toEqual([]);
      yield* Effect.sync(() => retiring.interruptUnsafe());
      yield* Deferred.succeed(pauseBind.proceed, undefined);
      yield* Fiber.join(binding);
      yield* Fiber.await(retiring);
      expect(launchers).toEqual(new Set());
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect.each([{ hubReports: "off", outcome: "succeeds" }] as const)(
  "iOS shutdown $outcome when serve-sim rejects it and the hub reports the simulator $hubReports",
  ({ hubReports, outcome }) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("22222222-2222-2222-2222-222222222222");
      const paths: string[] = [];
      let listed: "booted" | "off" | "missing" = "booted";
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators:
                  listed === "missing"
                    ? []
                    : [
                        {
                          id: deviceId,
                          name: "iPhone",
                          platform: "ios",
                          version: "26",
                          physical: false,
                          booted: listed === "booted",
                        },
                      ],
                errors: listed === "missing" ? [{ message: "simctl list failed" }] : [],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/shutdown") {
            // serve-sim runs `simctl shutdown` bare and returns its failure as-is.
            listed = hubReports;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { ok: false, error: "Unable to shutdown device in current state: Shutdown" },
                { status: 500 },
              ),
            );
          }
          throw new Error(`Unexpected hub path: ${path}`);
        }),
      );
      const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      yield* service.list;
      const exit = yield* Effect.exit(service.shutdown({ deviceId, platform: "ios" }));
      expect(paths.filter((path) => path.endsWith("shutdown"))).toEqual([
        "/vendor/serve-sim/grid/api/shutdown",
      ]);
      yield* Effect.flip(
        ready.devices.shutdown({ id: deviceId, platform: "ios", requireConfirmation: true }),
      );
      if (outcome === "succeeds") {
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(false);
      } else {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(true);
      }
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

describe("Android close with shutdown", () => {
  const openEmulator = Effect.fn("openEmulator")(function* () {
    const harness = yield* fixture();
    yield* harness.service.configure({ enabled: true });
    const threadId = ThreadId.make("android-close");
    const session = yield* harness.service.open({
      threadId,
      deviceId: "Pixel_API_35",
      platform: "android",
    });
    expect(session.deviceId).toBe("emulator-5554");
    return { ...harness, threadId };
  });

  it.effect("closes the session on a retry once the emulator has exited", () =>
    Effect.gen(function* () {
      const { service, connection, endDevice, threadId } = yield* openEmulator();
      // The hub's `adb emu kill` fails once the serial is gone, so every attempt is rejected.
      connection.failShutdown = true;
      const first = yield* Effect.exit(service.close({ threadId, shutdown: true }));
      expect(Exit.isFailure(first)).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);

      endDevice();
      yield* service.close({ threadId, shutdown: true });
      expect((yield* service.state).sessions).toEqual([]);
    }),
  );
});

it.effect.each([LOCAL_DEVICE_HOST_ID])(
  "retains hub inventory on %s when AVD enumeration fails and recovers on retry",
  (hostId) =>
    Effect.gen(function* () {
      let enumeration = { code: 1, stdout: "private stdout", stderr: "private stderr" };
      const run: DeviceHost.DeviceHostReady["run"] = (_, args) =>
        args[0] === "simctl"
          ? Effect.succeed({ code: 0, stdout: '{"devices":{}}', stderr: "" })
          : Effect.sync(() => enumeration);
      const hubDevices = [
        { id: "iphone", name: "iPhone", platform: "ios", physical: false },
        { id: "phone", name: "Pixel", platform: "android", physical: true },
        { id: "emulator-5554", name: "Running_AVD", platform: "android", physical: false },
      ].map((device) => ({ ...device, booted: true, version: "test" }));
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ simulators: hubDevices.slice(0, 1), emulators: hubDevices.slice(1) }),
          ),
        ),
      );
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: hostId,
        label: "Test device host",
        summary: Effect.succeed({
          id: hostId,
          kind: hostId === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
          label: "Test device host",
          platforms: [{ platform: "android", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stop: Effect.void,
        stopAgent: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[hostId, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HttpClient.HttpClient, http),
      );

      const incomplete = yield* service.list;
      expect(incomplete.devices).toEqual(hubDevices.map((device) => ({ ...device, hostId })));
      expect(incomplete.hostStatuses[hostId]).toEqual({
        status: "ready",
        androidDiscoveryIncomplete: true,
        detail:
          "Could not list Android virtual devices (emulator -list-avds, exit code 1). Discovered devices remain available.",
      });
      if (hostId === LOCAL_DEVICE_HOST_ID) {
        expect(incomplete.hostStatusDetail).toBe(incomplete.hostStatuses[hostId]?.detail);
      }

      enumeration = { code: 0, stdout: "Running_AVD\r\nStopped_AVD\nStopped_AVD\n", stderr: "" };
      const recovered = yield* service.retryHost(hostId);
      expect(recovered.devices).toEqual([
        ...hubDevices.map((device) => ({ ...device, hostId })),
        {
          hostId,
          id: "Stopped_AVD",
          name: "Stopped_AVD",
          platform: "android",
          version: "Android",
          booted: false,
          physical: false,
        },
      ]);
      expect(recovered.hostStatuses[hostId]).toEqual({ status: "ready" });
      if (hostId === LOCAL_DEVICE_HOST_ID) expect(recovered.hostStatusDetail).toBeUndefined();
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect(
  "manual updates install only the selected tool without enabling access or starting helpers",
  () =>
    Effect.gen(function* () {
      const installed: string[] = [];
      const { service, starts, agentStarts, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        (tool) =>
          Effect.sync(() => {
            installed.push(tool);
          }),
      );
      const before = yield* service.state;
      const state = yield* service.updateTool("agent");
      expect(installed).toEqual(["agent"]);
      expect(state.supportsToolUpdate).toBe(true);
      expect(state.hostStatus).toBe(before.hostStatus);
      expect(state.agentAccessEnabled).toBe(before.agentAccessEnabled);
      expect(state.revision).toBeGreaterThan(before.revision);
      expect(starts).toEqual([]);
      expect(agentStarts).toEqual([]);
      expect(requests).toEqual([]);
      yield* service.updateTool("hub");
      expect(installed).toEqual(["agent", "hub"]);
    }),
);

it.effect("reconciles SSH host settings without publishing no-op changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-reconcile-" });
    const settings = yield* ServerSettings.ServerSettingsService;
    // Each change is acknowledged after reconciliation consumed it, so no-ops are observable.
    const changes = yield* Queue.unbounded<{ value: Settings; done: Deferred.Deferred<void> }>();
    const removedFiles: string[] = [];
    const localHost: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        label: "Local",
        kind: "local",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      current: Effect.succeed(null),
      ensureReady: () => Effect.die("Unexpected device launch"),
      ensureAgentReady: () => Effect.die("Unexpected agent launch"),
      stop: Effect.void,
      stopAgent: Effect.void,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provide(layerProjections),
      Effect.provideService(DeviceHost.DeviceHost, localHost),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(changes).pipe(
            Stream.flatMap(({ value, done }) =>
              Stream.make(value).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      }),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          remove: (file) => Effect.sync(() => void removedFiles.push(file)),
        }),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Unexpected helper launch"),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.make(new TextEncoder().encode("hostname 192.0.2.1\nport 22\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    );
    const update = Effect.fnUntraced(function* (deviceHosts: ReadonlyArray<SshDeviceHostConfig>) {
      const value = yield* settings.updateSettings({ deviceHosts: [...deviceHosts] });
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(changes, { value, done });
      yield* Deferred.await(done);
      return yield* service.state;
    });

    const initial = yield* service.state;
    expect(yield* update([])).toEqual(initial);

    const host: SshDeviceHostConfig = {
      kind: "ssh",
      id: "remote",
      label: "Remote",
      target: "remote-fixture",
    };
    const added = yield* update([host]);
    expect(added.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID, host.id]);
    expect(yield* update([{ ...host }])).toEqual(added);

    yield* service.setHostStatus(host.id, { status: "failed", detail: "stale" });
    const removed = yield* update([]);
    expect(removed.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID]);
    expect(removed.hostStatuses[host.id]).toBeUndefined();
    expect(removedFiles).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        layerSecretResolver,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect.each(["exit"] as const)("a failed tool update reports a safe %s failure", (failure) =>
  Effect.gen(function* () {
    const host: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        kind: "local",
        label: "Test server",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      ensureReady: () => Effect.die("Updating a tool does not start the hub"),
      ensureAgentReady: () => Effect.die("Updating a tool does not start the agent"),
      current: Effect.succeed(null),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
    const npmFailure = {
      code: ChildProcessSpawner.ExitCode(243),
      stdout: "",
      stderr: "npm error EACCES https://private:credential@registry.example.test/expo-device-hub",
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provide(layerProjections),
      Effect.provideService(DeviceHost.DeviceHost, host),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ command, args }) =>
          failure === "exit"
            ? Effect.succeed(npmFailure)
            : Effect.fail(
                new ProcessRunner.ProcessSpawnError({
                  command,
                  argumentCount: args.length,
                  cause: PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                    description: "private diagnostic text",
                  }),
                }),
              ),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Updating a tool makes no hub requests")),
      ),
    );

    const error = yield* service.updateTool("hub").pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "DeviceOperationError",
      reason: failure === "exit" ? "command_failed" : "package_manager_missing",
    });
    expect(error.message).toBe(
      failure === "exit"
        ? "Device update device tool failed: The device command failed (exit code 243)."
        : "Device update device tool failed: Device support needs npm, which is not on the CCode server's PATH. Install npm (it comes with Node.js from nodejs.org), restart CCode, then retry.",
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ enableDeviceSupport: true }),
        layerSecretResolver,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-update-" }),
        NodeCrypto.layer,
        NetService.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

describe("agent session release on close", () => {
  const openClaim = (
    service: DeviceService.DeviceService["Service"],
    threadId: ThreadId,
    deviceId = "Pixel_API_35",
  ) => service.open({ threadId, deviceId, platform: "android" });

  it.effect.each(["close", "shutdown", "idle"] as const)(
    "does not close a released daemon session again via the launcher on %s",
    (mode) =>
      Effect.gen(function* () {
        const fallback: string[] = [];
        const { service, closedSessions } = yield* fixture(
          Effect.void,
          undefined,
          false,
          undefined,
          false,
          undefined,
          {
            launchers: {
              bind: ({ session }) => Effect.succeed(session),
              prune: () => Effect.void,
              release: (launcher) =>
                Effect.sync(() => {
                  fallback.push(launcher);
                }),
            },
          },
        );
        yield* service.configure({ enabled: true, agentAccessEnabled: true });
        const threadId = ThreadId.make("bound");
        const claim = yield* openClaim(service, threadId);
        yield* service.agentLauncher({ ...claim, targetArgs: [] });
        if (mode === "idle") {
          const [current] = yield* service.agentClaims({
            ...claim,
            threadId: ThreadId.make("other"),
          });
          expect(yield* service.releaseIdleClaim(current!, Effect.succeed(true))).toBe(true);
        } else yield* service.close({ threadId, shutdown: mode === "shutdown" });
        expect(closedSessions).toHaveLength(1);
        expect(fallback).toEqual([]);
        expect((yield* service.state).sessions).toEqual([]);
      }),
  );

  it.effect("releases only the caller's session, keeps the device booted, and is idempotent", () =>
    Effect.gen(function* () {
      const { service, closedSessions, requests } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("closing");
      const other = ThreadId.make("other");
      const session = yield* openClaim(service, threadId);
      yield* openClaim(service, other, session.deviceId);
      expect(
        yield* service
          .close({ threadId, shutdown: true }, { allowAgentShutdown: () => Effect.succeed(true) })
          .pipe(Effect.flip),
      ).toMatchObject({
        _tag: "DeviceHostUnavailableError",
      });
      yield* service.close({ threadId, deviceId: session.deviceId });
      yield* service.close({ threadId, deviceId: session.deviceId });
      const error = yield* service
        .close({ threadId, deviceId: session.deviceId, shutdown: true })
        .pipe(Effect.flip);
      expect(error.message).toContain("no shutdown was attempted");
      const name = yield* agentDeviceSession(threadId, session.hostId, session.deviceId).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(closedSessions).toEqual([
        {
          jsonrpc: "2.0",
          id: name,
          method: "agent_device.command",
          params: { command: "close", session: name, positionals: [], flags: {} },
        },
      ]);
      const state = yield* service.state;
      expect(state.sessions.map((entry) => entry.threadId)).toEqual([other]);
      expect(state.devices.find((entry) => entry.id === session.deviceId)?.booted).toBe(true);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
    }),
  );

  it.effect("resource cleanup cannot claim a pre-existing or reopened device tab", () =>
    Effect.gen(function* () {
      const { service, closedSessions } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const target = {
        threadId: ThreadId.make("reserved"),
        deviceId: "Pixel_API_35",
        platform: "android" as const,
      };
      const agent = { agentSession: true, agentLeaseId: "lease" };
      const close = service.close(
        { threadId: target.threadId },
        { expectedLeaseId: "lease", shutdownExclusiveAgentBoot: true },
      );
      const { deviceId } = yield* service.open(target, agent);
      expect(
        yield* service
          .close(
            { threadId: target.threadId, shutdown: true },
            { allowAgentShutdown: () => Effect.succeed(false) },
          )
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "DeviceHostUnavailableError" });
      expect((yield* service.state).sessions).toHaveLength(1);
      yield* close;
      expect((yield* service.state).sessions).toEqual([]);
      yield* service.open({ ...target, deviceId }, agent);
      yield* service.open({ ...target, deviceId });
      yield* service.open({ ...target, deviceId }, agent);
      yield* close;
      expect((yield* service.state).sessions).toHaveLength(1);
      expect(closedSessions).toHaveLength(1);
    }),
  );

  it.effect.each(["reject"] as const)("retains retryable state on %s", (failure) =>
    Effect.gen(function* () {
      let fail = true;
      const { service, requests, closedSessions } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.sync(() => (fail ? failure : "ok")) },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("retry");
      yield* openClaim(service, threadId);
      const exit = yield* Effect.exit(service.close({ threadId, shutdown: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
      fail = false;
      yield* service.close({ threadId });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(closedSessions).toHaveLength(2);
    }),
  );

  it.effect.each([true])("accepts a missing agent session, shutdown=%s", (shutdown) =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.succeed("missing") },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("no-claim");
      yield* openClaim(service, threadId);
      yield* service.close({ threadId, shutdown });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(shutdown);
    }),
  );

  it.effect("keeps an idle claim whose thread resumed while its release waited for the lock", () =>
    Effect.gen(function* () {
      const { service, closedSessions } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const holder = ThreadId.make("holder");
      const claim = yield* openClaim(service, holder);
      const running = yield* Ref.make(false);
      const reads = yield* Ref.make(0);
      const idle = Ref.update(reads, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(running)),
        Effect.map((isRunning) => !isRunning),
      );
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const blocker = yield* service
        .withLifecycleLock(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const releasing = yield* service.releaseIdleClaim(claim, idle).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      // The release is parked on the lock without having judged the holder yet.
      expect(yield* Ref.get(reads)).toBe(0);
      yield* Ref.set(running, true);
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(blocker);
      expect(yield* Fiber.join(releasing)).toBe(false);
      expect((yield* service.state).sessions).toEqual([claim]);
      expect(closedSessions).toEqual([]);

      yield* service.close({ threadId: holder });
      const reopened = yield* openClaim(service, holder, claim.deviceId);
      yield* Ref.set(running, false);
      // A claim read before a reopen does not release the reopened session.
      expect(yield* service.releaseIdleClaim(claim, idle)).toBe(false);
      expect(yield* service.releaseIdleClaim(reopened, idle)).toBe(true);
      expect((yield* service.state).sessions).toEqual([]);
      expect(closedSessions).toHaveLength(2);
    }),
  );
});

describe("locating a device id across hosts", () => {
  const threadId = ThreadId.make("thread-locate");
  const thisMachine = { id: LOCAL_DEVICE_HOST_ID, label: "This machine" };
  const macMini = { id: "mac-mini", label: "Mac Mini" };
  const listingHost = (
    host: { readonly id: string; readonly label: string },
    ids: ReadonlyArray<string | { readonly id: string; readonly name: string }>,
    options?: {
      readonly list?: (
        defaultList: DeviceHost.DeviceOperations["list"],
      ) => DeviceHost.DeviceOperations["list"];
      readonly ensureAgentReady?: DeviceHost.DeviceHost["Service"]["ensureAgentReady"];
    },
  ): DeviceHost.DeviceHost["Service"] => {
    const devices = ids.map((entry) => ({
      ...(typeof entry === "string" ? { id: entry, name: entry } : entry),
      platform:
        typeof entry !== "string" || entry.startsWith("Pixel")
          ? ("android" as const)
          : ("ios" as const),
      version: "test",
      booted: true,
      physical: false,
    }));
    const defaultList: DeviceHost.DeviceOperations["list"] = Effect.succeed({
      devices,
      detail: undefined,
    });
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: {
        list: options?.list ? options.list(defaultList) : defaultList,
        boot: (device) => Effect.succeed(device.id),
        attach: () => Effect.void,
        shutdown: () => Effect.void,
        screenshot: () => Effect.succeed(new Uint8Array()),
      },
      // Opening an emulator checks its host for ffmpeg's H.264 encoder.
      run: () => Effect.succeed({ code: 0, stdout: " V....D libx264", stderr: "" }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return {
      ...host,
      summary: Effect.succeed({
        ...host,
        kind: host.id === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
        platforms: [
          { platform: "ios", available: true },
          { platform: "android", available: true },
        ],
        hubInstalled: true,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady:
        options?.ensureAgentReady ?? (() => Effect.die("Agent access is not used in this test")),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
  };
  it.effect.each([
    "retire",
    "intent-restart",
    "intent-at-commit",
    "intent-neighbor",
    "released-agent-reuse",
    "two-expired-unreadable",
    "two-expired-pending",
    "two-expired-clear",
    "lease-cleanup",
    "lease-upgrade",
    "lease-replaced",
    "lease-restart",
    "user-takeover",
    "user-start",
    "user-stop",
    "outside-boot",
    "run-during-teardown",
    "fresh-race",
    "fresh-only",
    "gone-session",
    "reopen-after-miss",
    "takeover-after-bind",
    "takeover-before-bind",
    "takeover-during-bind",
    "replace-during-bind",
    "takeover-read",
    "takeover-remove",
    "takeover-verify",
    "takeover-timeout",
    "power-timeout-open",
    "power-timeout-stop",
    "keep-failed-open",
    "keep-restart-open",
    "issued-disable",
    "issued-settings-toggle",
    "interrupted-disable",
    "settings-toggle-bind",
    "ack-unlink",
    "lost-close",
    "wrong-platform",
    "tools-takeover",
    "tools-detach",
    "registration-preflight",
    "changed-before-bind",
    "changed-during-bind",
    "disabled-during-bind",
    "rebind-after-death",
    "ack-sync",
    "ack-restart",
    "detached-restart",
    "claim-sync",
    "keep-parent-sync",
    "released-readback-sync",
    "daemon-restart",
    "daemon-disabled",
    "canceled-bind",
    "failed-prune-close",
    "released-no-boot",
    "released-restart",
    "released-write-fails",
    "keep-hold-revoke",
    "keep-hold",
    "keep-before-rename",
    "keep-after-rename",
    "keep-sync",
    "keep-sync-manual",
    "keep-sync-tabless",
    "detach-released",
    "detach-orphan",
    "detach-manual",
    "detach-agent",
    "held-deleted",
    "held-moved",
    "held-named",
    "held-intent-sync",
    "detach-mixed",
    "detach-exact-power",
    "detach-plain",
    "detach-delete-first",
    "detach-stopped-claim",
    "lock-order",
    "keep-unknown",
    "keep-manual",
    "keep-replaced",
    "keep-restart",
    "power-disagrees",
    "stop-incomplete",
    "keep-retry",
    "keep-power",
    "orphan-after-create",
    "orphan-after-delete",
    "deleted-owner",
    "moved-owner",
    "absent-owner",
    "unreadable-owner",
    "failed-stage",
    "failed-activation",
    "interrupted-activation",
    "failed-directory-sync",
    "interrupted-directory-sync",
    "lost-receipt",
    "keep",
    "modified",
    "replaced-directory",
    "unconfirmed",
    "unconfirmed-partial",
    "bulk",
    "reboot",
    "settled",
    "paired",
    "unknown-pairs",
    "failed-pairs",
    "missing-runtime",
    "missing-registry",
    "old-registry",
    "malformed-registry",
    "external-boot",
    "paired-before-close",
    "panel-close",
    "incomplete-shutdown",
    "partial",
    "attach-failed",
    "shutdown-failed",
    "busy-after-shutdown",
    "hold-during-release",
    "reboot-during-release",
    "hold-during-retirement",
    "changed-during-retirement",
    "changed-during-release",
    "event-during-release",
    "event-during-save",
    "interrupted-save",
    "early-edit-during-release",
    "disabled-during-release",
    "disabled-during-retirement",
    "failed-delete",
  ] as const)("isolates test simulators and checks ownership again after restart (%s)", (outcome) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const root = yield* fs.realPath(stateDir);
      const source = "11111111-1111-4111-8111-111111111111";
      const copy = "22222222-2222-4222-8222-222222222222";
      const orphanId = "33333333-3333-4333-8333-333333333333";
      const bindId = "55555555-5555-4555-8555-555555555555";
      const orphanOwner = ThreadId.make("orphan-owner");
      const binder = ThreadId.make("bind-owner");
      let orphaned = false;
      let pauseDaemon = false;
      let insideCommit = false;
      const scanned = yield* Deferred.make<boolean>();
      const commitNow = yield* Deferred.make<void>();
      const registryHeld = yield* Deferred.make<boolean>();
      const requestLauncher = yield* Deferred.make<void>();
      const launcherHeld = yield* Deferred.make<boolean>();
      const settingsHeld = yield* Deferred.make<boolean>();
      const runtime = "com.apple.CoreSimulator.SimRuntime.iOS-27-2";
      const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-17";
      const twoExpired = outcome.startsWith("two-expired-");
      const inventory = new Map([[source, "CCode Test existing"]]);
      const mutations: string[] = [];
      const booted = new Set<string>();
      const idle = {
        ...liveThreadShell(threadId, { activeRunId: null }),
        status: "idle" as const,
        updatedAt: yield* DateTime.now,
      };
      let shell: ReturnType<typeof liveThreadShell> = idle;
      let failList = false;
      let pending = "";
      let released = false;
      let boot = "2026-12-01T01:02:03Z";
      let partial = false;
      let attachFailed = false;
      let releaseProbes = 0;
      let retirementProbes = 0;
      let revision = 0;
      // A real simulator reports Shutdown while it is still writing its databases.
      let flushing = false;
      const observe = () =>
        Effect.sync(() => {
          const baseline = revision;
          return { changed: () => flushing || revision !== baseline };
        });
      const settle = () =>
        Effect.sync(() => {
          flushing = false;
          return outcome !== "busy-after-shutdown";
        });
      const settings = yield* ServerSettings.ServerSettingsService;
      const disable = settings
        .updateSettings({ enableAgentDeviceAccess: false })
        .pipe(Effect.orDie);
      const database = root + "/" + copy + "/data/db";
      const unconfirmed =
        outcome === "unconfirmed" ||
        outcome === "unconfirmed-partial" ||
        outcome === "orphan-after-create";
      const commands = new Set<string>();
      let interruptedDelete = false;
      let missingOwner = false;
      let missingRuntime = false;
      let daemonCloses = 0;
      let launcherCloses = 0;
      const bindEntered = yield* Deferred.make<void>();
      const bindResume = yield* Deferred.make<void>();
      const holdWritten = yield* Deferred.make<void>();
      const testPath = yield* Path.Path;
      const targets = root + "/device/targets";
      const other = targets + "/t3-aaaaaaaaaaaaaaaaaaaaaaaa";
      let oldPath = "";
      let issued = "";
      let noEndpoint = false;
      let daemonGone = false;
      let refuseClose = false;
      let refuseHold = false;
      const registration = {
        pid: 4321,
        httpPort: 8765,
        processStartTime: "fixture",
        token: "fixture-a",
      };
      const parse = (patch: Partial<typeof registration> & { version?: string }) =>
        simulatorRegistration(JSON.stringify({ ...registration, ...patch }));
      const daemon = (yield* parse({}))!.daemon;
      const replacement = (yield* parse({ token: "fixture-b" }))!.daemon;
      const next = (yield* parse({ pid: 4322, token: "fixture-b" }))!.daemon;
      let currentDaemon = daemon;
      const configured = new Map<string, string>();
      let ordinaryCloses = 0;
      let failedUnlink = false;
      const toolCalls: string[] = [];
      const closeEntered = yield* Deferred.make<void>();
      const closeResume = yield* Deferred.make<void>();
      let bindCount = 0;
      const grants: string[] = [];
      const lostReply = HttpClient.make((request) =>
        Effect.sync(() => {
          expect(request.url).toBe("http://agent.test/rpc");
          if (request.body._tag !== "Uint8Array") throw new Error("Missing close body");
          expect(decodeJson(new TextDecoder().decode(request.body.body))).toMatchObject({
            params: { command: "close", session: issued },
          });
          // The close committed, the first reply was lost and its retry also
          // failed. Only the third response proves that the session is absent.
          return HttpClientResponse.fromWeb(
            request,
            daemonCloses < 3
              ? new Response(daemonCloses === 1 ? "truncated" : "offline", {
                  status: daemonCloses === 1 ? 200 : 503,
                })
              : Response.json({ error: { data: { code: "SESSION_NOT_FOUND" } } }, { status: 404 }),
          );
        }),
      );
      const claimFile = root + "/test-simulators/" + copy + ".claim";
      const closedNames: string[] = [];
      let revocations = 0;
      let wroteHold = false;
      let detachWrites = 0;
      let failReadback = false;
      let failFirstHold = false;
      let failSync = false;
      // The atomic writer syncs the parent itself and ignores failures. Faults target the checked sync.
      let writerSync = false;
      let failDetachSync = false;
      let failIntentRemoval = false;
      let pauseAbsence = false;
      const checkingAbsence = yield* Deferred.make<boolean>();
      const answerAbsence = yield* Deferred.make<void>();
      let rejectedSyncs = 0;
      let skipSyncs = 0;
      let permissionFailure = false;
      const syncFault =
        outcome === "keep-sync" ||
        outcome === "keep-sync-manual" ||
        outcome === "keep-sync-tabless";
      const heldFault =
        outcome === "held-deleted" ||
        outcome === "held-moved" ||
        outcome === "held-named" ||
        outcome === "held-intent-sync";
      let blockIntentSync = outcome === "held-intent-sync";
      const injected =
        heldFault ||
        outcome === "keep-failed-open" ||
        outcome === "keep-before-rename" ||
        outcome === "keep-after-rename" ||
        syncFault ||
        outcome === "keep-unknown";
      let powerRejected = false;
      const registryDir = root + "/test-simulators";
      const detachIntent = registryDir + "/" + copy + ".detaching";
      let releaseWrites = 0;
      const diskFailure = Effect.fail(
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "sync",
          description: "simulated release write failure",
        }),
      );
      let unreadableIntent = false;
      let failedIntentReads = 0;
      const registryFs = FileSystem.FileSystem.of({
        ...fs,
        exists: (path) => {
          if (path === detachIntent && unreadableIntent) {
            failedIntentReads++;
            return diskFailure;
          }
          return fs.exists(path);
        },
        remove: (file, options) => {
          if (file === detachIntent && failIntentRemoval) {
            failIntentRemoval = false;
            return diskFailure;
          }
          if (file === claimFile && outcome === "ack-unlink" && !failedUnlink) {
            failedUnlink = true;
            return diskFailure;
          }
          return fs.remove(file, options);
        },
        readFileString: (path, encoding) =>
          failReadback && path === registryDir + "/registry.json"
            ? diskFailure
            : fs.readFileString(path, encoding),
        open: (path, options) =>
          fs.open(path, options).pipe(
            Effect.map((handle) => {
              if (path === registryDir && writerSync) {
                writerSync = false;
                return handle;
              }
              if (path === registryDir && rejectedSyncs > 0 && skipSyncs-- <= 0) {
                rejectedSyncs--;
                const error = PlatformError.systemError({
                  _tag: permissionFailure ? "PermissionDenied" : "Unknown",
                  module: "FileSystem",
                  method: "sync",
                  cause: Object.assign(new Error("fixture"), {
                    code: permissionFailure ? "EACCES" : "ENOTSUP",
                  }),
                });
                return withSync(handle, Effect.fail(error));
              }
              if (path === registryDir && failSync) {
                failSync = false;
                return withSync(handle, diskFailure);
              }
              if (
                path !== registryDir ||
                releaseWrites !== 2 ||
                !outcome.endsWith("-directory-sync")
              )
                return handle;
              return withSync(
                handle,
                outcome === "failed-directory-sync" ? diskFailure : Effect.interrupt,
              );
            }),
          ),
        rename: (from, to) =>
          Effect.gen(function* () {
            const registryWrite = to === registryDir + "/registry.json";
            if (interruptedDelete && registryWrite) return yield* diskFailure;
            if (registryWrite && refuseHold) return yield* diskFailure;
            if (
              registryWrite &&
              oldPath &&
              (outcome === "keep-hold" || outcome === "keep-hold-revoke") &&
              !failFirstHold
            ) {
              failFirstHold = true;
              return yield* diskFailure;
            }
            const failDetach = registryWrite && injected && wroteHold && ++detachWrites === 1;
            if (
              failDetach &&
              (heldFault || outcome === "keep-before-rename" || outcome === "keep-failed-open")
            )
              return yield* diskFailure;
            yield* fs.rename(from, to);
            if (to === detachIntent && blockIntentSync) {
              blockIntentSync = false;
              failSync = true;
            }
            if (registryWrite && failDetachSync && (yield* fs.exists(detachIntent))) {
              failDetachSync = false;
              failSync = true;
            }
            if (registryWrite && oldPath && !wroteHold) {
              wroteHold = true;
              yield* Deferred.succeed(holdWritten, undefined);
            }
            if (failDetach) {
              if (syncFault) failSync = true;
              else {
                failReadback = outcome === "keep-unknown";
                return yield* diskFailure;
              }
            }
          }).pipe(
            Effect.tap(() => {
              if (to !== registryDir + "/registry.json" || releaseProbes !== 2 || released)
                return Effect.void;
              releaseWrites++;
              if (releaseWrites === 1) {
                if (outcome === "failed-stage") return diskFailure;
                if (outcome === "interrupted-save") return Effect.interrupt;
                if (outcome === "event-during-save") revision++;
              }
              if (releaseWrites === 2) {
                if (outcome === "failed-activation") return diskFailure;
                if (outcome === "interrupted-activation") return Effect.interrupt;
              }
              return Effect.void;
            }),
            Effect.tap(() =>
              Effect.sync(() => {
                writerSync = from.endsWith("/contents.tmp");
              }),
            ),
          ),
      });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        simulatorDaemon: {
          registrationPath: root + "/synthetic-registration",
          current: Effect.gen(function* () {
            if (pauseDaemon) {
              pauseDaemon = false;
              yield* Deferred.succeed(launcherHeld, true);
              yield* Deferred.await(bindResume);
            }
            return noEndpoint ? undefined : currentDaemon;
          }),
          gone: (identity) =>
            Effect.gen(function* () {
              if (pauseAbsence) {
                pauseAbsence = false;
                yield* Deferred.succeed(checkingAbsence, true);
                yield* Deferred.await(answerAbsence);
              }
              return identity.pid === daemon.pid && daemonGone;
            }),

          close: (identity, name) =>
            Effect.gen(function* () {
              expect(identity).toEqual(daemon);
              expect(name).toBe(issued);
              closedNames.push(name);
              if (daemonGone) return true;
              if (identity.generation !== currentDaemon.generation) return false;
              daemonCloses++;
              if (outcome === "lost-close")
                return yield* Effect.isSuccess(
                  releaseAgentDeviceSession(lostReply, {
                    baseUrl: "http://agent.test",
                    token: "fixture",
                  })(name),
                );
              if (outcome === "tools-detach" && daemonCloses === 1) {
                yield* Deferred.succeed(closeEntered, undefined);
                yield* Deferred.await(closeResume);
              }
              if (outcome === "run-during-teardown") shell = liveThreadShell(threadId);
              if (outcome === "ack-sync" || outcome === "ack-restart") failSync = true;
              return (
                !refuseClose &&
                !(
                  daemonCloses === 1 &&
                  (outcome === "keep-retry" ||
                    outcome === "keep-power" ||
                    outcome === "keep-replaced" ||
                    outcome === "keep-restart" ||
                    outcome === "keep-restart-open" ||
                    outcome === "takeover-timeout")
                )
              );
            }),
        },
        releaseAgentSession: () =>
          Effect.sync(() => {
            ordinaryCloses++;
            daemonCloses++;
          }),
        devices: {
          fixedIdPlatforms: ["ios"],
          list: Effect.sync(() => ({
            iosDiscoveryIncomplete: partial,
            iosSimulatorDataPaths: new Map(
              [...inventory.keys()].map((id) => [id, root + "/" + id + "/data"] as const),
            ),
            devices: [...inventory]
              .filter(([id]) => !partial || id !== copy)
              .map(([id, name]) => ({
                id,
                name,
                platform: "ios" as const,
                physical: false,
                booted: booted.has(id) && !(powerRejected && outcome === "power-disagrees"),
                version: "iOS 27.2",
              })),
            detail: undefined,
          })),
          boot: ({ id }) =>
            Effect.gen(function* () {
              const data = root + "/" + id + "/data";
              yield* fs.makeDirectory(data, { recursive: true });
              yield* fs.writeFileString(data + "/db", "before");
              mutations.push("boot " + id);
              booted.add(id);
              return id;
            }).pipe(Effect.orDie),
          attach: () =>
            Effect.gen(function* () {
              if (!attachFailed && outcome === "attach-failed") {
                attachFailed = true;
                return yield* new DeviceOperationError({
                  operation: "open",
                  reason: "request_failed",
                  cause: "stream",
                });
              }
            }),
          shutdown: ({ id, requireConfirmation }) =>
            Effect.gen(function* () {
              mutations.push("shutdown " + id);
              flushing = true;
              if (
                outcome === "keep-power" ||
                outcome === "keep-failed-open" ||
                heldFault ||
                outcome === "detach-exact-power"
              )
                expect(requireConfirmation).toBe(true);
              if (
                !powerRejected &&
                (outcome === "power-disagrees" || outcome === "stop-incomplete")
              ) {
                powerRejected = true;
                partial = outcome === "stop-incomplete";
                // A permissive adapter would accept a stale stopped hub row here.
                if (!requireConfirmation) return;
                return yield* new DeviceOperationError({
                  operation: "shutdown",
                  reason: "request_failed",
                  cause: "still booted",
                });
              }
              booted.delete(id);
              if (outcome === "incomplete-shutdown") failList = true;
              if (outcome === "shutdown-failed") {
                expect(requireConfirmation).toBe(true);
                return yield* new DeviceOperationError({
                  operation: "shutdown",
                  reason: "request_failed",
                  cause: "lost response",
                });
              }
            }),
          screenshot: () =>
            Effect.sync(() => {
              toolCalls.push("screenshot");
              return minimalPng;
            }),
        },
        run: (command, args) =>
          Effect.gen(function* () {
            expect(command).toBe("xcrun");
            if (args[1] === "ui" || args[1] === "launch") {
              expect(args[2]).toBe(copy);
              toolCalls.push(args[1]);
              return { code: 0, stdout: "", stderr: "" };
            }
            expect(args[0]).toBe("simctl");
            if (args[2] === "pairs") {
              expect(args).toEqual(["simctl", "list", "pairs", "--json"]);
              if (released) {
                if (++retirementProbes === 2) {
                  if (outcome === "hold-during-retirement")
                    shell = { ...idle, pinnedAt: yield* DateTime.now };
                  if (outcome === "changed-during-retirement")
                    yield* fs.writeFileString(database, "edited").pipe(Effect.orDie);
                  if (outcome === "disabled-during-retirement") yield* disable;
                }
              } else if (
                !booted.has(copy) &&
                ++releaseProbes === 1 &&
                outcome === "early-edit-during-release"
              ) {
                yield* fs.writeFileString(database, "edited").pipe(Effect.orDie);
              } else if (!booted.has(copy) && releaseProbes === 2) {
                if (outcome === "event-during-release") revision++;
                if (outcome === "changed-during-release")
                  yield* fs.writeFileString(database, "edited").pipe(Effect.orDie);
                if (outcome === "hold-during-release")
                  shell = { ...idle, pinnedAt: yield* DateTime.now };
                if (outcome === "disabled-during-release") yield* disable;
                if (outcome === "reboot-during-release") boot = "2026-12-01T03:04:05Z";
              }
              if (released && outcome === "failed-pairs")
                return { code: 1, stderr: "", stdout: '{"pairs":{}}' };
              const phone = {
                udid:
                  (released && outcome === "paired") || outcome === "paired-before-close"
                    ? copy
                    : source,
              };
              const watch = { udid: "33333333-3333-4333-8333-333333333333" };
              const pair =
                released && outcome === "unknown-pairs"
                  ? { watch }
                  : { phone, watch, state: "(inactive, disconnected)" };
              return {
                code: 0,
                stderr: "",
                stdout: JSON.stringify({
                  pairs: { "44444444-4444-4444-8444-444444444444": pair },
                }),
              };
            }
            if (args[1] === "list") {
              if (released && outcome === "missing-runtime")
                return { code: 0, stderr: "", stdout: '{"devices":{}}' };
              const devices = [...inventory].map(([udid, name]) => ({
                udid,
                name,
                state: booted.has(udid) ? "Booted" : "Shutdown",
                isAvailable: true,
                deviceTypeIdentifier: type,
                dataPath: root + "/" + udid + "/data",
                lastUsedAt: mutations.includes("boot " + udid) ? boot : null,
              }));
              return {
                code: failList ? 1 : 0,
                stderr: "",
                stdout: JSON.stringify({
                  runtimes: [
                    {
                      identifier: runtime,
                      name: "iOS 27.2",
                      isAvailable: !missingRuntime,
                      supportedDeviceTypes: [{ identifier: type, name: "iPhone 17" }],
                    },
                  ],
                  devices: { [runtime]: devices },
                }),
              };
            }
            if (args[1] === "create") {
              expect(args.slice(3)).toEqual([type, runtime]);
              mutations.push("create");
              if (unconfirmed) {
                pending = "pending-" + args[2]!.split(" ").at(-1);
                inventory.set(copy, args[2]!);
                return { code: 1, stderr: "", stdout: "" };
              }
              const id =
                outcome === "lock-order"
                  ? [copy, orphanId, bindId][inventory.size - 1]!
                  : twoExpired && inventory.has(copy)
                    ? bindId
                    : copy;
              if (twoExpired) expect(inventory.has(id)).toBe(false);
              inventory.set(id, args[2]!);
              return { code: 0, stderr: "", stdout: id + "\n" };
            }
            if (outcome.startsWith("detach-") && (args[1] === "rename" || args[1] === "erase")) {
              const rename = args[1] === "rename";
              expect(args).toEqual(["simctl", args[1], copy, ...(rename ? ["Kept fixture"] : [])]);
              mutations.push(args.slice(1).join(" "));
              if (rename) inventory.set(copy, "Kept fixture");
              return { code: 0, stderr: "", stdout: "" };
            }
            const removed = twoExpired && args[2] === bindId ? bindId : copy;
            expect(args).toEqual(["simctl", "delete", removed]);
            mutations.push("delete " + removed);
            if (outcome === "failed-delete" && mutations.length === 4)
              return { code: 1, stderr: "busy", stdout: "" };
            inventory.delete(removed);
            if (outcome === "orphan-after-delete") interruptedDelete = true;
            return { code: 0, stderr: "", stdout: "" };
          }),
      };
      yield* fs.makeDirectory(root + "/" + copy);
      yield* fs.writeFileString(root + "/" + copy + "/device.plist", "fixture");
      const currentHost = Effect.sync(() => {
        if (!noEndpoint) return ready;
        const { releaseAgentSession: _release, ...withoutEndpoint } = ready;
        return withoutEndpoint;
      });
      const host = {
        ...listingHost(thisMachine, []),
        current: currentHost,
        ensureReady: () => currentHost,
        ensureAgentReady: () =>
          Effect.sync(() => ({
            ...ready,
            agentDevice: {
              baseUrl: "http://agent.test",
              token: currentDaemon === daemon ? registration.token : "fixture-b",
              entryPath: "/agent",
            },
          })),
        stopAgent: Effect.sync(() => {
          noEndpoint = true;
        }),
      };
      const start = Effect.gen(function* () {
        const managed = yield* TestSimulators.makeWithObserver(observe, settle).pipe(
          Effect.provideService(FileSystem.FileSystem, registryFs),
          Effect.provide(
            projectionsWith({
              getThreadShell: (id) =>
                Effect.sync(() =>
                  id !== threadId
                    ? { ...idle, id }
                    : missingOwner ||
                        (released &&
                          (outcome === "deleted-owner" ||
                            outcome === "absent-owner" ||
                            outcome === "unreadable-owner"))
                      ? null
                      : shell,
                ),
              findThread: (id) => {
                if (outcome === "lock-order" && id !== threadId)
                  return Effect.succeed(
                    idleThreadProjection({
                      ...idle,
                      id,
                      deletedAt: orphaned && id === orphanOwner ? idle.updatedAt : null,
                    }).thread,
                  );
                if (missingOwner)
                  return Effect.succeed(
                    idleThreadProjection({ ...idle, id, deletedAt: idle.updatedAt }).thread,
                  );
                if (released && outcome === "unreadable-owner")
                  return Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "offline" }),
                  );
                return Effect.sync(() =>
                  released && outcome === "absent-owner"
                    ? null
                    : idleThreadProjection(
                        released && outcome === "deleted-owner"
                          ? { ...shell, deletedAt: shell.updatedAt }
                          : shell,
                      ).thread,
                );
              },
            }),
          ),
        );
        return yield* DeviceService.makeWithHosts(
          new Map([[host.id, host]]),
          undefined,
          (_hostId, endpoint, _deviceId, simulator) =>
            Effect.sync(() => {
              const path = simulator
                ? targets + "/" + simulator.session + "/" + simulator.generation + "/endpoint.json"
                : root + "/ordinary.json";
              configured.set(path, endpoint.token);
              return path;
            }),
          undefined,
          {
            bind: ({ session, simulator }) =>
              Effect.gen(function* () {
                issued = session;
                bindCount++;
                if (simulator) grants.push(simulator.grant);
                const directory =
                  targets +
                  "/" +
                  session +
                  (simulator ? "/" + simulator.generation + "-" + simulator.grant : "");
                oldPath = directory + "/agent-device";
                yield* fs.makeDirectory(directory, { recursive: true });
                yield* fs.writeFileString(oldPath, "synthetic");
                yield* fs.writeFileString(directory + "/agent-device-launcher.mjs", "synthetic");
                commands.add(session);
                if (
                  outcome === "canceled-bind" ||
                  (outcome === "interrupted-disable" && bindCount === 1)
                )
                  return yield* Effect.interrupt;
                if (
                  outcome === "takeover-during-bind" ||
                  outcome === "replace-during-bind" ||
                  outcome === "changed-during-bind" ||
                  outcome === "disabled-during-bind" ||
                  (outcome === "settings-toggle-bind" && bindCount === 1)
                ) {
                  yield* Deferred.succeed(bindEntered, undefined);
                  yield* Deferred.await(bindResume);
                }
                return oldPath;
              }).pipe(Effect.orDie),
            revoke: (session) =>
              Effect.gen(function* () {
                const first = ++revocations === 1;
                let reads = 0;
                const launcherFs = FileSystem.FileSystem.of({
                  ...fs,
                  readDirectory: (path) =>
                    Effect.suspend(() =>
                      first &&
                      path === targets &&
                      ++reads ===
                        (outcome === "takeover-read" ? 1 : outcome === "takeover-verify" ? 2 : -1)
                        ? diskFailure
                        : fs.readDirectory(path),
                    ),
                  remove: (path, options) =>
                    first &&
                    (outcome === "takeover-remove" ||
                      outcome === "failed-prune-close" ||
                      outcome === "keep-hold-revoke") &&
                    path === targets + "/" + session
                      ? diskFailure
                      : fs.remove(path, options),
                });
                const removed = yield* revokeAgentDeviceLauncher(root, session).pipe(
                  Effect.provideService(FileSystem.FileSystem, launcherFs),
                  Effect.provideService(Path.Path, testPath),
                );
                if (removed) commands.delete(session);
                return removed;
              }),
            release: () =>
              Effect.sync(() => {
                launcherCloses++;
              }),
            prune: (live) =>
              Effect.sync(() => {
                for (const id of commands) if (!live.has(id)) commands.delete(id);
              }),
          },
          outcome === "intent-at-commit"
            ? {
                ...managed,
                checkRetirement: (run, id, commit) =>
                  managed.checkRetirement(run, id, (mutation) =>
                    commit(
                      Effect.gen(function* () {
                        // Both scans are complete. Inject the conflict immediately before final revalidation.
                        const nonce = yield* fs
                          .readFileString(registryDir + "/" + id)
                          .pipe(Effect.orDie);
                        yield* fs.writeFileString(detachIntent, nonce).pipe(Effect.orDie);
                        return yield* mutation;
                      }),
                    ),
                  ),
              }
            : outcome !== "lock-order"
              ? managed
              : {
                  ...managed,
                  checkRetirement: (run, id, commit) =>
                    managed.checkRetirement(run, id, (mutation) =>
                      Effect.gen(function* () {
                        yield* Deferred.succeed(scanned, true);
                        yield* Deferred.await(commitNow);
                        return yield* commit(
                          Effect.gen(function* () {
                            insideCommit = true;
                            yield* Deferred.succeed(settingsHeld, true);
                            return yield* mutation;
                          }).pipe(
                            Effect.ensuring(
                              Effect.sync(() => {
                                insideCommit = false;
                              }),
                            ),
                          ),
                        );
                      }),
                    ),
                  retainOrphan: (run, id, revoke) =>
                    managed.retainOrphan(run, id, (key, owner) =>
                      Effect.gen(function* () {
                        yield* Deferred.succeed(registryHeld, true);
                        yield* Deferred.await(requestLauncher);
                        yield* Deferred.succeed(bindResume, undefined);
                        yield* revoke(key, owner);
                      }),
                    ),
                },
        ).pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, {
            ...settings,
            // Fail immediately if the binder tries to queue behind the blocked commit.
            withSettingsSnapshot: (use) =>
              insideCommit
                ? Effect.die("launcher attempted to reacquire settings during retirement")
                : settings.withSettingsSnapshot(use),
          }),
        );
      });
      const service = yield* start;
      const input = {
        threadId,
        deviceId: source,
        platform: "ios" as const,
        hostId: thisMachine.id,
      };
      const openCopy = (devices: typeof service, mode: "reuse" | "fresh" = "reuse") =>
        Effect.gen(function* () {
          const deviceId = yield* devices.allocateTestSimulator(input, mode);
          return yield* devices.open(
            { ...input, deviceId },
            {
              agentSession: true,
              testSimulator: mode,
              ...(outcome === "lease-cleanup" ? { agentLeaseId: "lease" } : {}),
            },
          );
        });
      failList = true;
      yield* Effect.flip(openCopy(service));
      failList = false;
      const recoverOrphans = Effect.gen(function* () {
        const registry = registryDir + "/registry.json";
        const { entries } = yield* decodeRegistryEntries(yield* fs.readFileString(registry));
        expect(entries).toHaveLength(1);
        const additional = [3, 4, 5].map((n) => {
          const reservation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa" + n;
          const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb" + n;
          inventory.set(id, "CCode Test iPhone-17 " + reservation);
          return {
            threadId: "lost-" + n,
            projectId: idle.projectId,
            reservation,
            runtime,
            deviceType: type,
            copy: null,
          };
        });
        yield* fs.writeFileString(
          registry,
          JSON.stringify({ version: 1, entries: [...entries, ...additional] }),
        );
        const old = [...inventory];
        const effects = [...mutations];
        const clean = yield* start;
        const blocked = yield* Effect.flip(
          clean.allocateTestSimulator({ ...input, threadId: ThreadId.make("new-owner") }, "reuse"),
        );
        expect(blocked.message).toContain("All four");
        const catalog = clean.iosSimulator({ type: "catalog", hostId: input.hostId });
        const forget = (reservation: string) =>
          clean.iosSimulator({ type: "forgetReservation", hostId: input.hostId, reservation });
        expect((yield* catalog)[0]?.orphanedReservations).toBeUndefined();
        missingOwner = true;
        const ids = (yield* catalog)[0]?.orphanedReservations ?? [];
        expect(ids).toHaveLength(4);
        missingRuntime = true;
        expect(yield* catalog).toEqual([]);
        yield* Effect.flip(forget(ids[0]!));
        missingRuntime = false;
        missingOwner = false;
        yield* Effect.flip(forget(ids[0]!));
        missingOwner = true;
        for (const id of ids) yield* forget(id);
        yield* Effect.flip(forget(ids[0]!));
        expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({ entries: [] });
        yield* TestClock.adjust("25 hours");
        yield* (yield* start).retireTestSimulators;
        expect(mutations).toEqual(effects);
        expect([...inventory]).toEqual(old);
      });
      if (unconfirmed) {
        yield* Effect.flip(openCopy(service));
        if (outcome === "orphan-after-create") {
          yield* recoverOrphans;
          expect(mutations).toEqual(["create"]);
          return;
        }
        const recovered = yield* start;
        const ambiguous = (yield* recovered.list).devices.find((row) => row.id === copy);
        expect(ambiguous?.temporary).toBeUndefined();
        expect(ambiguous?.stale).toBe(true);
        const error = yield* Effect.flip(openCopy(recovered));
        expect(error.message).toContain(pending);
        yield* Effect.flip(
          recovered.open({ ...input, deviceId: copy, threadId: ThreadId.make("other") }),
        );
        partial = outcome === "unconfirmed-partial";
        yield* recovered.list;
        yield* recovered.close({ ...input, deviceId: pending }, { keepTestSimulator: true });
        const kept = (yield* recovered.state).devices.find((row) => row.id === copy);
        expect(kept?.id).toBe(copy);
        expect(kept?.stale).toBe(partial ? true : undefined);
        partial = false;
        expect(
          (yield* recovered.list).devices.find((row) => row.id === copy)?.stale,
        ).toBeUndefined();
        expect(mutations).toEqual(["create"]);
        return;
      }
      const target = { ...input, deviceId: copy };
      const prepare = (devices: typeof service, expectedSession: DeviceSession) =>
        Effect.gen(function* () {
          const agent = yield* devices.agentTarget(target);
          return devices.agentLauncher({
            ...target,
            expectedSession,
            targetArgs: ["--platform", "ios", "--udid", copy, ...agent.args],
          });
        });
      const expectProtected = Effect.gen(function* () {
        yield* TestClock.adjust("25 hours");
        yield* (yield* start).retireTestSimulators;
        expect(inventory.has(copy)).toBe(true);
        expect(mutations.filter((item) => item.startsWith("delete"))).toEqual([]);
      });
      if (outcome === "lock-order") {
        for (const id of [orphanId, bindId]) {
          yield* fs.makeDirectory(root + "/" + id);
          yield* fs.writeFileString(root + "/" + id + "/device.plist", "fixture");
        }
        const closing = yield* openCopy(service);
        yield* service.close(
          { ...target, shutdown: true },
          {
            releaseTestSimulator: true,
            expectedSession: closing,
          },
        );
        released = true;
        expect(
          yield* service.allocateTestSimulator({ ...input, threadId: orphanOwner }, "reuse"),
        ).toBe(orphanId);
        expect(yield* service.allocateTestSimulator({ ...input, threadId: binder }, "reuse")).toBe(
          bindId,
        );
        const third = { ...target, threadId: binder, deviceId: bindId };
        const opened = yield* service.open(third, { agentSession: true, testSimulator: "reuse" });
        const agent = yield* service.agentTarget(third);
        orphaned = true;
        yield* TestClock.adjust("25 hours");
        // Stop A after both scans, B inside registry ownership, C inside launcher ownership.
        const retirement = yield* Effect.forkChild(
          service.retireTestSimulators.pipe(
            Effect.ensuring(Deferred.succeed(scanned, false)),
            Effect.ensuring(Deferred.succeed(settingsHeld, false)),
          ),
        );
        expect(yield* Deferred.await(scanned)).toBe(true);
        const keep = yield* Effect.forkChild(
          service
            .iosSimulator({
              type: "retain",
              hostId: input.hostId,
              deviceId: orphanId,
            })
            .pipe(Effect.ensuring(Deferred.succeed(registryHeld, false))),
        );
        expect(yield* Deferred.await(registryHeld)).toBe(true);
        pauseDaemon = true;
        const binding = yield* Effect.forkChild(
          service
            .agentLauncher({
              ...third,
              expectedSession: opened,
              targetArgs: ["--platform", "ios", "--udid", bindId, ...agent.args],
            })
            .pipe(Effect.ensuring(Deferred.succeed(launcherHeld, false))),
        );
        expect(yield* Deferred.await(launcherHeld)).toBe(true);
        yield* Deferred.succeed(commitNow, undefined);
        expect(yield* Deferred.await(settingsHeld)).toBe(true);
        yield* Deferred.succeed(requestLauncher, undefined);
        expect(Option.isSome(yield* Fiber.join(binding))).toBe(true);
        yield* Fiber.join(keep);
        yield* Fiber.join(retirement);
        expect(commands.has(issued)).toBe(true);
        expect([daemonCloses, launcherCloses, ordinaryCloses]).toEqual([0, 0, 0]);
        expect(mutations).toEqual([
          "create",
          "boot " + copy,
          "shutdown " + copy,
          "create",
          "create",
          "boot " + bindId,
          "delete " + copy,
        ]);
        const devices = (yield* service.list).devices;
        expect(devices.find((row) => row.id === orphanId)).toMatchObject({ booted: false });
        expect(devices.find((row) => row.id === orphanId)?.temporary).toBeUndefined();
        expect(devices.find((row) => row.id === bindId)?.temporary).toBe(true);
        yield* disable;
        expect(yield* fs.exists(registryDir + "/launcher-access")).toBe(false);
        return;
      }
      const launch = service.action({ ...target, type: "launchApp", appId: "com.example.fixture" });
      const checkTools = (active: typeof service, allowed: boolean) =>
        Effect.gen(function* () {
          toolCalls.length = 0;
          const action = active.action({
            ...target,
            type: "launchApp",
            appId: "com.example.fixture",
          });
          if (allowed) {
            yield* active.screenshot(target);
            yield* active.detail(target);
            yield* action;
            expect(toolCalls).toContain("screenshot");
            expect(toolCalls).toContain("ui");
            expect(toolCalls.filter((name) => name === "launch")).toHaveLength(1);
          } else {
            yield* Effect.flip(active.screenshot(target));
            yield* Effect.flip(active.detail(target));
            yield* Effect.flip(action);
            expect(toolCalls).toEqual([]);
          }
          toolCalls.length = 0;
        });
      const denied = checkTools(service, false);
      const permitted = checkTools(service, true);
      if (
        outcome === "issued-disable" ||
        outcome === "issued-settings-toggle" ||
        outcome === "interrupted-disable" ||
        outcome === "settings-toggle-bind"
      ) {
        const original = yield* openCopy(service);
        const bind = yield* prepare(service, original);
        yield* denied;
        const marker = registryDir + "/launcher-access";
        const before = yield* fs.readFileString(marker);
        const binding = yield* Effect.forkChild(bind);
        if (outcome === "settings-toggle-bind") {
          yield* Deferred.await(bindEntered);
          yield* disable;
          expect(yield* fs.exists(marker)).toBe(false);
          yield* settings.updateSettings({ enableAgentDeviceAccess: true });
          yield* Deferred.succeed(bindResume, undefined);
          expect(Option.isNone(yield* Fiber.join(binding))).toBe(true);
        } else {
          if (outcome === "interrupted-disable")
            expect(Exit.hasInterrupts(yield* Fiber.await(binding))).toBe(true);
          else expect(Option.isSome(yield* Fiber.join(binding))).toBe(true);
          yield* checkTools(service, outcome !== "interrupted-disable");
          expect(yield* fs.exists(oldPath)).toBe(true);
          if (outcome === "issued-settings-toggle") {
            currentDaemon = replacement;
            yield* denied;
            currentDaemon = daemon;
            yield* disable;
            yield* denied;
            yield* settings.updateSettings({ enableAgentDeviceAccess: true });
            // Reading tools applied the opt-out and stopped the daemon. Reopening starts it again.
            expect(noEndpoint).toBe(true);
            noEndpoint = false;
          } else {
            yield* service.configure({ agentAccessEnabled: false });
            expect(yield* fs.exists(marker)).toBe(false);
            // The service forgot its endpoint. The original registration still answers.
            noEndpoint = false;
            expect(yield* ready.simulatorDaemon!.current).toEqual(daemon);
            yield* denied;
            yield* service.configure({ agentAccessEnabled: true });
          }
        }
        expect(yield* fs.exists(marker)).toBe(false);
        yield* denied;
        if (outcome === "issued-settings-toggle") {
          // A different tab can issue a new grant while the original tab is still open.
          yield* fs.writeFileString(marker, "77777777-7777-4777-8777-777777777777");
          yield* denied;
        }
        const first = oldPath;
        const reopened = yield* openCopy(service);
        yield* denied;
        const after = yield* fs.readFileString(marker);
        expect(after).not.toBe(before);
        expect(Option.isSome(yield* yield* prepare(service, reopened))).toBe(true);
        yield* permitted;
        expect(grants).toEqual([before, after]);
        expect(first).not.toBe(oldPath);
        expect(daemonCloses).toBe(0);
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (outcome === "ack-unlink") {
        const original = yield* openCopy(service);
        expect(Option.isSome(yield* yield* prepare(service, original))).toBe(true);
        refuseClose = true;
        yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
        refuseClose = false;
        const replacement = yield* service.open(target, { agentSession: true });
        expect(replacement.temporary).toBeUndefined();
        expect(failedUnlink).toBe(true);
        expect(decodeJson(yield* fs.readFileString(claimFile))).toMatchObject({
          acknowledged: true,
        });
        const agent = yield* service.agentTarget(target);
        expect(
          Option.isSome(yield* service.agentLauncher({ ...target, targetArgs: agent.args })),
        ).toBe(true);
        const before = revocations;
        const another = { ...target, threadId: ThreadId.make("another") };
        expect(yield* service.agentClaims(another)).toEqual([replacement]);
        yield* service.open(another);
        expect(yield* fs.exists(claimFile)).toBe(false);
        expect(yield* fs.exists(oldPath)).toBe(true);
        expect(commands.has(agent.session)).toBe(true);
        expect(yield* service.agentClaims(another)).toEqual([replacement]);
        expect(revocations).toBe(before);
        expect(daemonCloses).toBe(2);
        expect(ordinaryCloses).toBe(0);
        return;
      }
      if (outcome === "lost-close") {
        const original = yield* openCopy(service);
        expect(Option.isSome(yield* yield* prepare(service, original))).toBe(true);
        yield* Effect.flip(service.close(target));
        expect(decodeJson(yield* fs.readFileString(claimFile))).toMatchObject({ closing: true });
        yield* Effect.flip(openCopy(service));
        expect((yield* service.state).sessions[0]).toBe(original);
        expect(bindCount).toBe(1);
        const reopened = yield* openCopy(service);
        expect(reopened).not.toBe(original);
        expect(daemonCloses).toBe(3);
        expect(yield* fs.exists(claimFile)).toBe(false);
        expect(Option.isSome(yield* yield* prepare(service, reopened))).toBe(true);
        expect((yield* service.state).sessions[0]).toBe(reopened);
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (outcome === "wrong-platform") {
        const original = yield* openCopy(service);
        expect(Option.isSome(yield* yield* prepare(service, original))).toBe(true);
        const reject = Effect.gen(function* () {
          const before = yield* service.state;
          const claim = yield* fs.readFileString(claimFile);
          const disk = yield* fs.readFileString(registryDir + "/registry.json");
          const command = yield* fs.exists(oldPath);
          const effects = [
            daemonCloses,
            launcherCloses,
            ordinaryCloses,
            revocations,
            commands.size,
          ];
          const error = yield* Effect.flip(service.shutdown({ ...target, platform: "android" }));
          expect(error._tag).toBe("DeviceNotFoundError");
          expect((yield* service.state).sessions[0]).toBe(before.sessions[0]);
          expect(yield* fs.readFileString(claimFile)).toBe(claim);
          expect(yield* fs.readFileString(registryDir + "/registry.json")).toBe(disk);
          expect(yield* fs.exists(oldPath)).toBe(command);
          expect([
            daemonCloses,
            launcherCloses,
            ordinaryCloses,
            revocations,
            commands.size,
          ]).toEqual(effects);
          expect(mutations).toEqual(["create", "boot " + copy]);
        });
        yield* reject;
        refuseClose = true;
        yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
        expect((yield* service.state).sessions[0]?.temporary).toBeUndefined();
        yield* reject;
        return;
      }
      if (outcome === "tools-takeover" || outcome === "tools-detach") {
        const original = yield* openCopy(service);
        expect(Option.isSome(yield* yield* prepare(service, original))).toBe(true);
        yield* permitted;
        refuseClose = true;
        if (outcome === "tools-detach") {
          const keep = yield* Effect.forkChild(
            Effect.flip(service.close(target, { keepTestSimulator: true })),
          );
          yield* Deferred.await(closeEntered);
          const requested = yield* Deferred.make<void>();
          const action = yield* Effect.forkChild(
            Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.flip(launch))),
          );
          yield* Deferred.await(requested);
          yield* Deferred.succeed(closeResume, undefined);
          yield* Fiber.join(keep);
          yield* Fiber.join(action);
        } else yield* Effect.flip(service.open(target));
        yield* Effect.flip(service.screenshot(target));
        yield* Effect.flip(service.detail(target));
        yield* Effect.flip(launch);
        expect(toolCalls).toEqual([]);
        expect(daemonCloses).toBe(1);
        expect(yield* fs.exists(claimFile)).toBe(true);
        refuseClose = false;
        yield* service.open(target);
        expect(yield* fs.exists(claimFile)).toBe(false);
        yield* permitted;
        return;
      }
      if (outcome === "registration-preflight") {
        expect(
          yield* simulatorRegistration(JSON.stringify({ httpPort: 8765, token: "fixture" })),
        ).toBeUndefined();
        expect(yield* parse({ processStartTime: " " })).toBeUndefined();
        expect(yield* parse({ version: "incompatible" })).toBeUndefined();
        expect(yield* parse({ token: "" })).toBeUndefined();
        expect(daemon.generation).not.toBe(replacement.generation);
        noEndpoint = true;
        yield* Effect.flip(openCopy(service, "fresh"));
        expect(mutations).toEqual([]);
        yield* service.open({ ...input, boot: false });
        expect((yield* service.state).sessions[0]?.deviceId).toBe(source);
        yield* service.close(input);
        noEndpoint = false;
        yield* service.allocateTestSimulator(input, "fresh");
        noEndpoint = true;
        const fresh = service.open(target, { agentSession: true, testSimulator: "fresh" });
        yield* Effect.flip(fresh);
        expect(mutations).toEqual(["create"]);
        expect((yield* service.state).sessions).toEqual([]);
        noEndpoint = false;
        expect((yield* fresh).deviceId).toBe(copy);
        return;
      }
      if (
        outcome === "changed-before-bind" ||
        outcome === "changed-during-bind" ||
        outcome === "disabled-during-bind" ||
        outcome === "rebind-after-death" ||
        outcome === "ack-sync" ||
        outcome === "ack-restart" ||
        outcome === "detached-restart" ||
        outcome === "claim-sync"
      ) {
        const original = yield* openCopy(service);
        const bind = yield* prepare(service, original);
        yield* fs.makeDirectory(other, { recursive: true });
        yield* fs.writeFileString(other + "/agent-device", "neighbor");
        const [originalConfig] = configured.keys();
        if (outcome === "changed-before-bind" || outcome === "claim-sync") {
          if (outcome === "claim-sync") rejectedSyncs = 1;
          else currentDaemon = replacement;
          yield* Effect.flip(bind);
          expect(rejectedSyncs).toBe(0);
          expect(commands.size).toBe(0);
          expect(issued).toBe("");
          expect(yield* fs.exists(claimFile)).toBe(outcome === "claim-sync");
          currentDaemon = daemon;
          yield* denied;
        } else if (outcome === "changed-during-bind" || outcome === "disabled-during-bind") {
          const binding = yield* Effect.forkChild(bind);
          yield* Deferred.await(bindEntered);
          if (outcome === "disabled-during-bind")
            yield* service.configure({ agentAccessEnabled: false });
          else currentDaemon = replacement;
          yield* Deferred.succeed(bindResume, undefined);
          expect(Option.isNone(yield* Fiber.join(binding))).toBe(true);
          expect(yield* fs.exists(oldPath)).toBe(false);
          expect(yield* fs.exists(claimFile)).toBe(true);
          currentDaemon = daemon;
          noEndpoint = false;
          if (outcome === "disabled-during-bind")
            yield* service.configure({ agentAccessEnabled: true });
          yield* denied;
          currentDaemon = replacement;
          const ordinary = yield* service.agentTarget(input);
          expect(ordinary.args[1]).not.toBe(originalConfig);
          expect(configured.get(originalConfig!)).toBe("fixture-a");
          expect(configured.get(ordinary.args[1]!)).toBe("fixture-b");
          yield* Effect.flip(service.open(target));
          expect(daemonCloses).toBe(0);
        } else {
          expect(Option.isSome(yield* bind)).toBe(true);
          const first = oldPath;
          if (outcome === "rebind-after-death") {
            currentDaemon = replacement;
            const ordinary = yield* service.agentTarget(input);
            expect(configured.get(ordinary.args[1]!)).toBe("fixture-b");
            expect(configured.get(originalConfig!)).toBe("fixture-a");
            yield* Effect.flip(openCopy(service));
            expect((yield* service.state).sessions[0]).toBe(original);
            expect(yield* fs.exists(first)).toBe(true);
            daemonGone = true;
            currentDaemon = next;
            const reopened = yield* openCopy(service);
            expect(yield* fs.exists(first)).toBe(false);
            expect(Option.isSome(yield* yield* prepare(service, reopened))).toBe(true);
            expect(oldPath).not.toBe(first);
            expect(daemonCloses).toBe(0);
            expect(decodeJson(yield* fs.readFileString(claimFile))).toEqual({
              id: copy,
              owner: threadId,
              daemon: next,
            });
          } else {
            const keep = service.close(target, { keepTestSimulator: true });
            refuseClose = outcome === "detached-restart";
            yield* Effect.flip(keep);
            expect(daemonCloses).toBe(1);
            expect(yield* fs.exists(first)).toBe(false);
            const active = outcome === "ack-sync" ? service : yield* start;
            currentDaemon = replacement;
            if (outcome === "detached-restart") {
              booted.delete(copy);
              const another = { ...target, threadId: ThreadId.make("other"), boot: false };
              for (const candidate of [daemon, replacement, undefined]) {
                noEndpoint = !candidate;
                currentDaemon = candidate ?? replacement;
                expect((yield* Effect.flip(active.open(another))).message).toContain(
                  "prior session",
                );
                expect((yield* Effect.flip(active.shutdown(target))).message).toContain(
                  "prior session",
                );
                expect((yield* Effect.flip(active.detail(target))).message).toContain(
                  "prior session",
                );
                for (const action of [
                  { type: "rename", name: "Renamed" },
                  { type: "erase" },
                  { type: "delete" },
                ] as const)
                  expect(
                    (yield* Effect.flip(
                      active.iosSimulator({
                        ...action,
                        hostId: target.hostId,
                        deviceId: copy,
                      }),
                    )).message,
                  ).toContain("prior session");
                expect(yield* fs.exists(claimFile)).toBe(true);
                expect((yield* active.state).sessions).toEqual([]);
              }
              daemonGone = true;
              expect((yield* active.open(another)).threadId).toBe(another.threadId);
            } else {
              expect(decodeJson(yield* fs.readFileString(claimFile))).toMatchObject({
                daemon,
                acknowledged: true,
              });
              if (active === service) yield* keep;
              const session = yield* active.open(target, { agentSession: true });
              expect(session.temporary).toBeUndefined();
              const agent = yield* active.agentTarget(target);
              expect(
                Option.isSome(yield* active.agentLauncher({ ...target, targetArgs: agent.args })),
              ).toBe(true);
            }
            expect(daemonCloses).toBe(1);
            expect(closedNames).toHaveLength(1);
            expect(yield* fs.exists(claimFile)).toBe(false);
          }
        }
        expect(ordinaryCloses).toBe(0);
        expect(yield* fs.readFileString(other + "/agent-device")).toBe("neighbor");
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (
        outcome === "power-timeout-open" ||
        outcome === "power-timeout-stop" ||
        outcome === "keep-failed-open" ||
        outcome === "keep-restart-open" ||
        outcome === "daemon-restart" ||
        outcome === "daemon-disabled" ||
        outcome === "canceled-bind" ||
        outcome === "failed-prune-close" ||
        outcome === "keep-hold-revoke"
      ) {
        const original = yield* openCopy(service);
        yield* fs.makeDirectory(other, { recursive: true });
        yield* fs.writeFileString(other + "/agent-device", "neighbor");
        const bind = yield* prepare(service, original);
        if (outcome === "canceled-bind") {
          const exit = yield* Fiber.await(yield* Effect.forkChild(bind));
          expect(Exit.hasInterrupts(exit)).toBe(true);
        } else expect(Option.isSome(yield* bind)).toBe(true);
        expect(yield* fs.exists(oldPath)).toBe(true);
        expect(decodeJson(yield* fs.readFileString(claimFile))).toEqual({
          owner: threadId,
          id: copy,
          daemon,
        });
        refuseClose = true;
        if (outcome === "power-timeout-open" || outcome === "power-timeout-stop") {
          yield* Effect.flip(service.close({ ...target, shutdown: true }));
        } else if (
          outcome === "keep-failed-open" ||
          outcome === "keep-restart-open" ||
          outcome === "keep-hold-revoke"
        ) {
          const error = yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
          if (outcome === "keep-hold-revoke")
            expect(error.message).toContain("hold on disk or revoke");
          else
            expect(error.message).toContain(
              outcome === "keep-failed-open" ? "not confirmed" : "keep true",
            );
        } else if (outcome === "daemon-disabled") {
          yield* service.configure({ agentAccessEnabled: false });
          expect(noEndpoint).toBe(true);
        } else if (outcome === "failed-prune-close") {
          yield* Effect.flip(service.open(target));
          yield* Effect.flip(service.close(target));
        }
        const restart =
          outcome === "daemon-restart" ||
          outcome === "keep-restart-open" ||
          outcome === "failed-prune-close";
        const active = restart ? yield* start : service;
        const transfer = () =>
          outcome === "power-timeout-stop"
            ? active.shutdown(target)
            : active.open({ ...target, boot: false }).pipe(Effect.asVoid);
        const failure = yield* Effect.flip(transfer());
        expect(failure.message).toContain("prior session");
        expect(yield* fs.exists(claimFile)).toBe(true);
        expect(yield* fs.exists(oldPath)).toBe(false);
        expect(booted.has(copy)).toBe(true);
        if (restart) expect((yield* active.state).sessions).toEqual([]);
        if (outcome !== "keep-restart-open")
          expect(
            decodeJson(yield* fs.readFileString(registryDir + "/registry.json")),
          ).toMatchObject({
            entries: [{ copy: { userHeld: true, release: null } }],
          });
        if (outcome === "daemon-disabled") daemonGone = true;
        else refuseClose = false;
        yield* transfer();
        expect(yield* fs.exists(claimFile)).toBe(false);
        expect((yield* active.state).sessions).toHaveLength(
          outcome === "power-timeout-stop" ? 0 : 1,
        );
        expect(booted.has(copy)).toBe(outcome !== "power-timeout-stop");
        expect(closedNames.length).toBeGreaterThanOrEqual(2);
        expect(new Set(closedNames)).toEqual(new Set([issued]));
        if (outcome === "keep-failed-open") {
          expect(yield* fs.exists(detachIntent)).toBe(false);
          yield* active.shutdown(target);
          expect(booted.has(copy)).toBe(false);
          expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        }
        expect(yield* fs.readFileString(other + "/agent-device")).toBe("neighbor");
        yield* expectProtected;
        return;
      }
      if (outcome === "reopen-after-miss") {
        yield* openCopy(service);
        yield* service.close(target);
        const lookup = yield* service.locateSession(target);
        expect(Option.isNone(lookup)).toBe(true);
        const delayedClose = service.close(
          { ...target, shutdown: true },
          {
            expectedSession: Option.getOrNull(lookup),
            allowAgentShutdown: () => Effect.succeed(true),
          },
        );
        const replacement = yield* openCopy(service);
        expect((yield* Effect.flip(delayedClose)).message).toContain("session changed");
        expect((yield* service.state).sessions[0]).toBe(replacement);
        expect(booted.has(copy)).toBe(true);
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (
        outcome === "takeover-during-bind" ||
        outcome === "replace-during-bind" ||
        outcome === "takeover-read" ||
        outcome === "takeover-remove" ||
        outcome === "takeover-verify" ||
        outcome === "takeover-timeout"
      ) {
        const opened = yield* openCopy(service);
        yield* fs.makeDirectory(other, { recursive: true });
        yield* fs.writeFileString(other + "/agent-device", "unrelated");
        const bind = yield* prepare(service, opened);
        if (outcome === "takeover-during-bind" || outcome === "replace-during-bind") {
          const binding = yield* Effect.forkChild(bind);
          yield* Deferred.await(bindEntered);
          expect(yield* fs.exists(oldPath)).toBe(true);
          if (outcome === "replace-during-bind") {
            const replacement = yield* openCopy(service);
            yield* Deferred.succeed(bindResume, undefined);
            expect(Option.isNone(yield* Fiber.join(binding))).toBe(true);
            expect((yield* service.state).sessions[0]).toBe(replacement);
            expect(Option.isSome(yield* yield* prepare(service, replacement))).toBe(true);
            expect(revocations).toBe(0);
            expect(yield* fs.readFileString(other + "/agent-device")).toBe("unrelated");
            return;
          }
          const taking = yield* Effect.forkChild(service.open(target));
          yield* Deferred.await(holdWritten);
          yield* Deferred.succeed(bindResume, undefined);
          expect(Option.isNone(yield* Fiber.join(binding))).toBe(true);
          const manual = yield* Fiber.join(taking);
          expect((yield* service.state).sessions[0]).toBe(manual);
        } else {
          expect(Option.isSome(yield* bind)).toBe(true);
          const failure = yield* Effect.flip(service.open(target));
          expect(failure.message).toContain(
            outcome === "takeover-timeout" ? "prior session" : "prior launcher",
          );
          expect((yield* service.state).sessions[0]).toBe(opened);
          expect(Option.isNone(yield* bind)).toBe(true);
          expect(yield* fs.exists(oldPath)).toBe(
            outcome === "takeover-read" || outcome === "takeover-remove",
          );
          expect(
            decodeJson(yield* fs.readFileString(registryDir + "/registry.json")),
          ).toMatchObject({
            entries: [{ copy: { userHeld: true, release: null } }],
          });
          yield* Effect.flip(openCopy(service));
          const manual = yield* service.open(target);
          expect((yield* service.state).sessions[0]).toBe(manual);
          expect(revocations).toBe(2);
        }
        expect(yield* fs.exists(oldPath)).toBe(false);
        expect(yield* fs.exists(oldPath + "-launcher.mjs")).toBe(false);
        expect(yield* fs.readFileString(other + "/agent-device")).toBe("unrelated");
        expect(daemonCloses).toBe(outcome === "takeover-timeout" ? 2 : 1);
        expect(booted.has(copy)).toBe(true);
        yield* expectProtected;
        return;
      }
      const closeCounts = () => [daemonCloses, launcherCloses, ordinaryCloses, revocations];
      if (heldFault) {
        const session = yield* openCopy(service);
        expect(Option.isSome(yield* yield* prepare(service, session))).toBe(true);
        const marker = registryDir + "/" + copy;
        const registry = registryDir + "/registry.json";
        const nonce = yield* fs.readFileString(marker);
        const claim = yield* fs.readFileString(claimFile);
        const unheld = yield* fs.readFileString(registry);
        const baseline = [...mutations];
        const before = closeCounts();
        yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
        expect(mutations).toEqual(baseline);
        expect(closeCounts().slice(0, 3)).toEqual(before.slice(0, 3));
        expect(revocations).toBe(before[3]! + 1);
        expect(yield* fs.readFileString(detachIntent)).toBe(nonce);
        const disk = yield* fs.readFileString(registry);
        expect(decodeJson(disk)).toMatchObject({
          entries: [
            { threadId, reservation: nonce, copy: { id: copy, userHeld: true, release: null } },
          ],
        });
        expect(blockIntentSync).toBe(false);
        expect(detachWrites).toBe(outcome === "held-intent-sync" ? 0 : 1);
        if (outcome === "held-deleted") missingOwner = true;
        if (outcome === "held-moved") shell = { ...idle, projectId: ProjectId.make("other") };
        const active = outcome === "held-named" ? service : yield* start;
        const orphan = outcome === "held-deleted" || outcome === "held-moved";
        const listed = (yield* active.list).devices.find((d) => d.id === copy);
        expect(listed?.temporary).toBe(true);
        expect(!!listed?.orphaned).toBe(orphan);
        const keepOrphan = active.iosSimulator({
          type: "retain",
          hostId: target.hostId,
          deviceId: copy,
        });
        if (orphan) {
          yield* Effect.flip(active.open({ ...target, boot: false }));
          yield* Effect.flip(keepOrphan);
        }
        const stop =
          outcome === "held-named"
            ? active.close({ threadId, deviceId: copy, shutdown: true })
            : active.shutdown(target);
        const prior = closeCounts();
        const refuse = Effect.gen(function* () {
          yield* Effect.flip(stop);
          expect(mutations).toEqual(baseline);
          expect(closeCounts()).toEqual(prior);
          expect(yield* fs.readFileString(claimFile)).toBe(claim);
          expect(yield* fs.exists(detachIntent)).toBe(true);
          expect((yield* active.state).sessions[0]).toBe(
            outcome === "held-named" ? session : undefined,
          );
        });
        if (outcome === "held-named") {
          // The original service still has the protective overlay, but the disk disagrees.
          yield* fs.writeFileString(registry, JSON.stringify({ version: 1, entries: [] }));
          yield* refuse;
          yield* fs.writeFileString(registry, disk);
        }
        if (orphan) {
          yield* fs.writeFileString(registry, unheld);
          yield* refuse;
          yield* fs.writeFileString(registry, disk.replaceAll(copy, orphanId));
          yield* refuse;
          yield* fs.writeFileString(registry, disk);
        }
        yield* fs.writeFileString(detachIntent, orphanId);
        yield* refuse;
        yield* fs.writeFileString(detachIntent, nonce);
        yield* fs.rename(marker, marker + ".saved");
        yield* refuse;
        yield* fs.writeFileString(marker, orphanId);
        yield* refuse;
        yield* fs.rename(marker + ".saved", marker);
        const tree = root + "/" + copy;
        yield* fs.rename(tree, tree + "-saved");
        yield* fs.makeDirectory(tree + "/data", { recursive: true });
        yield* fs.writeFileString(tree + "/device.plist", "replacement");
        yield* refuse;
        yield* fs.rename(tree, tree + "-replacement");
        yield* fs.rename(tree + "-saved", tree);
        failSync = true;
        yield* refuse;
        expect(failSync).toBe(false);
        failIntentRemoval = true;
        yield* refuse;
        expect(failIntentRemoval).toBe(false);
        expect(yield* fs.readFileString(registry)).toBe(disk);
        // Clearing an abandoned intent cannot substitute for the original daemon's reply.
        refuseClose = true;
        expect((yield* Effect.flip(stop)).message).toContain("prior session");
        expect(yield* fs.exists(detachIntent)).toBe(false);
        expect(yield* fs.exists(claimFile)).toBe(true);
        expect(mutations).toEqual(baseline);
        refuseClose = false;
        yield* stop;
        expect(mutations).toEqual([...baseline, "shutdown " + copy]);
        expect(yield* fs.readFileString(registry)).toBe(disk);
        expect(yield* fs.readFileString(marker)).toBe(nonce);
        expect(yield* fs.exists(claimFile)).toBe(false);
        expect((yield* active.state).sessions).toEqual([]);
        yield* expectProtected;
        if (orphan) {
          yield* keepOrphan;
          expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({ entries: [] });
          expect(yield* fs.exists(marker)).toBe(false);
          expect(inventory.has(copy)).toBe(true);
          expect(mutations).toEqual([...baseline, "shutdown " + copy]);
        }
        return;
      }
      // Mirror the named close handler's nullable lookup and both local host forms.
      const shutdownMiss = (active: typeof service, deviceId: string, explicit: boolean) =>
        Effect.gen(function* () {
          const scope = { threadId, deviceId, ...(explicit ? { hostId: target.hostId } : {}) };
          const expectedSession = Option.getOrNull(yield* active.locateSession(scope));
          expect(expectedSession).toBeNull();
          return active.close(
            { ...scope, shutdown: true },
            {
              expectedSession,
              allowAgentShutdown: () => Effect.die("A lookup miss cannot authorize shutdown"),
            },
          );
        });
      const rejectMiss = (active: typeof service) =>
        Effect.gen(function* () {
          const before = [...mutations];
          const counts = closeCounts();
          const tabs = (yield* active.state).sessions;
          for (const explicit of [true, false]) {
            const miss = yield* shutdownMiss(active, copy, explicit);
            expect((yield* Effect.flip(miss)).message).toContain("Shutdown was not confirmed");
            const unrelated = yield* shutdownMiss(active, orphanId, explicit);
            expect((yield* Effect.flip(unrelated)).message).toContain("no shutdown was attempted");
          }
          expect((yield* active.state).sessions).toEqual(tabs);
          expect(closeCounts()).toEqual(counts);
          expect(mutations).toEqual(before);
        });
      if (
        outcome === "detach-released" ||
        outcome === "detach-orphan" ||
        outcome === "detach-manual" ||
        outcome === "detach-agent" ||
        outcome === "detach-plain" ||
        outcome === "detach-mixed" ||
        outcome === "detach-exact-power" ||
        outcome === "detach-delete-first" ||
        outcome === "detach-stopped-claim"
      ) {
        const stopped =
          outcome === "detach-released" ||
          outcome === "detach-orphan" ||
          outcome === "detach-delete-first";
        const marker = registryDir + "/" + copy;
        const receipt = marker + ".release";
        const local = { hostId: target.hostId, deviceId: copy };
        const neighborClaim = registryDir + "/" + source + ".claim";
        if (outcome === "detach-mixed") yield* service.open({ ...input, boot: false });
        if (outcome === "detach-orphan") {
          expect(yield* service.allocateTestSimulator(input, "reuse")).toBe(copy);
          missingOwner = true;
          expect((yield* service.list).devices.find((d) => d.id === copy)?.orphaned).toBe(true);
          failIntentRemoval = true;
        } else {
          const session = yield* openCopy(service);
          if (stopped) {
            yield* service.close(
              { ...target, shutdown: true },
              {
                releaseTestSimulator: true,
                expectedSession: session,
              },
            );
            released = true;
            expect(
              decodeJson(yield* fs.readFileString(registryDir + "/registry.json")),
            ).toMatchObject({
              entries: [{ copy: { release: { receipt: yield* fs.readFileString(receipt) } } }],
            });
          } else {
            expect(Option.isSome(yield* yield* prepare(service, session))).toBe(true);
            if (
              outcome === "detach-manual" ||
              outcome === "detach-plain" ||
              outcome === "detach-mixed"
            )
              yield* service.open(target);
            if (outcome === "detach-mixed")
              yield* fs.writeFileString(
                neighborClaim,
                JSON.stringify({ id: source, owner: threadId, daemon }),
              );
          }
          failDetachSync = true;
        }
        const nonce = yield* fs.readFileString(marker);
        const proof = released ? yield* fs.readFileString(receipt) : undefined;
        const keep =
          outcome === "detach-orphan"
            ? service.iosSimulator({ ...local, type: "retain" }).pipe(Effect.asVoid)
            : service.close(target, { keepTestSimulator: true });
        const beforeKeep = [...mutations];
        const countsBeforeKeep = closeCounts();
        expect((yield* Effect.flip(keep)).message).toContain("storage sync");
        expect(mutations).toEqual(beforeKeep);
        expect(closeCounts().slice(0, 3)).toEqual(countsBeforeKeep.slice(0, 3));
        expect(revocations).toBe(countsBeforeKeep[3]! + 1);
        expect([failDetachSync, failIntentRemoval, failSync]).toEqual([false, false, false]);
        expect(yield* fs.readFileString(detachIntent)).toBe(nonce);
        expect(decodeJson(yield* fs.readFileString(registryDir + "/registry.json"))).toMatchObject({
          entries: [],
        });
        const prior = [...mutations];
        const originalTabs = (yield* service.state).sessions;
        expect(originalTabs).toHaveLength(stopped ? 0 : outcome === "detach-mixed" ? 2 : 1);
        const effects = closeCounts;
        const counts = effects();
        const management = (active: typeof service) =>
          [
            active
              .iosSimulator({ ...local, type: "rename", name: "Kept fixture" })
              .pipe(Effect.asVoid),
            active.iosSimulator({ ...local, type: "erase" }).pipe(Effect.asVoid),
            active.iosSimulator({ ...local, type: "delete" }).pipe(Effect.asVoid),
          ] as const;
        const refuse = (active: typeof service) =>
          Effect.gen(function* () {
            const tabs = (yield* active.state).sessions;
            const row = (yield* active.list).devices.find((d) => d.id === copy);
            expect(row).toMatchObject({ id: copy, booted: !stopped });
            expect(row?.temporary).toBeUndefined();
            const requests = stopped
              ? management(active)
              : [active.shutdown(target), active.shutdown({ deviceId: copy, platform: "ios" })];
            for (const request of requests) {
              yield* fs.writeFileString(detachIntent, orphanId);
              expect((yield* Effect.flip(request)).message).toContain("storage sync");
              expect(yield* fs.readFileString(detachIntent)).toBe(orphanId);
              yield* fs.writeFileString(detachIntent, nonce);
              failSync = true;
              expect((yield* Effect.flip(request)).message).toContain("storage sync");
              expect(failSync).toBe(false);
              expect(yield* fs.readFileString(detachIntent)).toBe(nonce);
              expect(yield* fs.readFileString(marker)).toBe(nonce);
              if (proof) expect(yield* fs.readFileString(receipt)).toBe(proof);
              expect(mutations).toEqual(prior);
              expect(effects()).toEqual(counts);
              expect(booted.has(copy)).toBe(!stopped);
              expect((yield* active.state).sessions).toHaveLength(tabs.length);
              expect((yield* active.state).sessions[0]).toBe(tabs[0]);
            }
          });
        yield* refuse(service);
        if (outcome === "detach-plain") {
          yield* service.close(target);
          expect((yield* service.state).sessions).toEqual([]);
          yield* rejectMiss(service);
          const same = yield* shutdownMiss(service, copy, true);
          const implicit = yield* shutdownMiss(service, copy, false);
          const replacement = yield* service.open({ ...target, boot: false });
          const afterOpen = effects();
          for (const late of [same, implicit]) {
            expect((yield* Effect.flip(late)).message).toContain("replacement tab");
            expect((yield* service.state).sessions[0]).toBe(replacement);
            expect(effects()).toEqual(afterOpen);
            expect(mutations).toEqual(prior);
          }
          return;
        }
        if (outcome === "detach-exact-power") {
          const power = service.close({ threadId, deviceId: copy, shutdown: true });
          failSync = true;
          expect((yield* Effect.flip(power)).message).toContain("storage sync");
          expect((yield* service.state).sessions[0]).toBe(originalTabs[0]);
          expect(effects()).toEqual(counts);
          expect(mutations).toEqual(prior);
          yield* power;
          expect(mutations).toEqual([...prior, "shutdown " + copy]);
          expect(daemonCloses).toBe(1);
          expect((yield* service.state).sessions).toEqual([]);
          return;
        }
        if (outcome === "detach-manual" || outcome === "detach-mixed") {
          for (const input of [
            { ...target, shutdown: true },
            { threadId, deviceId: copy, shutdown: true },
            { threadId, shutdown: true },
          ]) {
            expect((yield* Effect.flip(service.close(input))).message).toContain("storage sync");
            expect((yield* service.state).sessions[0]).toBe(originalTabs[0]);
            expect(mutations).toEqual(prior);
            expect(effects()).toEqual(counts);
          }
        }
        if (outcome === "detach-mixed") {
          expect(originalTabs.map((tab) => tab.deviceId)).toEqual([source, copy]);
          expect((yield* service.state).sessions[1]).toBe(originalTabs[1]);
          expect(decodeJson(yield* fs.readFileString(neighborClaim))).toEqual({
            id: source,
            owner: threadId,
            daemon,
          });
          return;
        }
        const restarted = yield* start;
        expect((yield* restarted.state).devices).toEqual([]);
        yield* rejectMiss(restarted);
        const wrong = yield* Effect.flip(
          restarted.shutdown({ deviceId: copy, platform: "android" }),
        );
        expect(wrong._tag).toBe("DeviceNotFoundError");
        yield* TestClock.adjust("25 hours");
        yield* restarted.retireTestSimulators;
        expect(mutations).toEqual(prior);
        yield* refuse(restarted);
        failIntentRemoval = true;
        const retry = stopped ? management(restarted)[2] : restarted.shutdown(target);
        expect((yield* Effect.flip(retry)).message).toContain("storage sync");
        expect(failIntentRemoval).toBe(false);
        expect(yield* fs.readFileString(detachIntent)).toBe(nonce);
        expect(yield* fs.readFileString(marker)).toBe(nonce);
        expect(mutations).toEqual(prior);
        expect(effects()).toEqual(counts);
        if (outcome === "detach-delete-first") {
          yield* retry;
          expect(mutations).toEqual([...prior, "delete " + copy]);
          expect(yield* fs.exists(detachIntent)).toBe(false);
          return;
        }
        if (outcome === "detach-stopped-claim") {
          booted.delete(copy);
          for (const request of management(restarted)) {
            expect((yield* Effect.flip(request)).message).toContain("prior session");
            expect(yield* fs.exists(claimFile)).toBe(true);
            expect(effects()).toEqual(counts);
            expect(mutations).toEqual(prior);
          }
          yield* rejectMiss(restarted);
          daemonGone = true;
          yield* management(restarted)[0];
          expect(mutations).toEqual([...prior, "rename " + copy + " Kept fixture"]);
          return;
        }
        if (stopped) {
          const [rename, erase, remove] = management(restarted);
          if (outcome === "detach-released") {
            yield* rename;
            yield* erase;
          } else {
            yield* erase;
            yield* rename;
          }
          const renamed = "rename " + copy + " Kept fixture";
          const erased = "erase " + copy;
          yield* remove;
          expect(mutations).toEqual([
            ...prior,
            ...(released ? [renamed, erased] : [erased, renamed]),
            "delete " + copy,
          ]);
          expect([...inventory.keys()]).toEqual([source]);
        } else {
          const active = outcome === "detach-agent" ? restarted : service;
          if (outcome === "detach-agent") {
            // Successful sync gives an ownerless caller no right to close a surviving daemon.
            pauseAbsence = true;
            const stop = yield* Effect.forkChild(
              Effect.flip(active.shutdown(target)).pipe(
                Effect.ensuring(Deferred.succeed(checkingAbsence, false)),
              ),
            );
            yield* Effect.gen(function* () {
              expect(yield* Deferred.await(checkingAbsence)).toBe(true);
              expect(yield* fs.exists(detachIntent)).toBe(false);
              expect(yield* fs.exists(claimFile)).toBe(true);
              expect(mutations).toEqual(prior);
              expect(effects()).toEqual(counts);
            }).pipe(Effect.ensuring(Deferred.succeed(answerAbsence, undefined)));
            expect((yield* Fiber.join(stop)).message).toContain("prior session");
            yield* rejectMiss(active);
            expect(yield* fs.exists(detachIntent)).toBe(false);
            expect(yield* fs.exists(claimFile)).toBe(true);
            expect(mutations).toEqual(prior);
            expect(effects()).toEqual(counts);
            daemonGone = true;
          }
          yield* active.shutdown(target);
          expect((yield* active.state).sessions).toEqual([]);
          expect(yield* fs.exists(claimFile)).toBe(false);
          expect(mutations).toEqual([...prior, "shutdown " + copy]);
        }
        expect(yield* fs.exists(detachIntent)).toBe(false);
        expect(yield* fs.exists(marker)).toBe(false);
        expect(yield* fs.exists(receipt)).toBe(false);
        return;
      }
      if (syncFault) {
        const original = yield* openCopy(service);
        const bind = yield* prepare(service, original);
        expect(Option.isSome(yield* bind)).toBe(true);
        yield* permitted;
        if (outcome === "keep-sync-manual") {
          yield* service.open(target);
          yield* permitted;
        }
        if (outcome === "keep-sync-tabless") yield* service.close(target);
        const failure = yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
        expect(failure.message).toContain("storage sync");
        expect(detachWrites).toBe(1);
        const now = yield* service.state;
        const prior = now.sessions[0];
        expect(now.sessions).toHaveLength(outcome === "keep-sync-tabless" ? 0 : 1);
        expect(prior?.temporary).toBeUndefined();
        expect(now.devices.find((d) => d.id === copy)?.temporary).toBeUndefined();
        expect(yield* fs.exists(oldPath)).toBe(false);
        expect(Option.isNone(yield* bind)).toBe(true);
        expect(decodeJson(yield* fs.readFileString(registryDir + "/registry.json"))).toMatchObject({
          entries: [],
        });
        const intent = registryDir + "/" + copy + ".detaching";
        expect(yield* fs.exists(intent)).toBe(true);
        yield* denied;
        failSync = true;
        expect((yield* Effect.flip(service.open({ ...target, boot: false }))).message).toContain(
          "storage sync",
        );
        expect((yield* service.state).sessions[0]).toBe(prior);
        yield* denied;
        const active = outcome === "keep-sync" ? service : yield* start;
        expect((yield* active.list).devices.find((d) => d.id === copy)?.temporary).toBeUndefined();
        yield* checkTools(active, false);
        if (outcome === "keep-sync-tabless") {
          const nonce = yield* fs.readFileString(intent);
          yield* fs.writeFileString(intent, orphanId);
          yield* Effect.flip(active.open({ ...target, boot: false }));
          yield* checkTools(active, false);
          yield* fs.writeFileString(intent, nonce);
        }
        yield* active.open({ ...target, boot: false });
        expect(yield* fs.exists(intent)).toBe(false);
        expect((yield* active.state).sessions[0]).not.toBe(prior);
        yield* checkTools(active, true);
        expect(mutations).toEqual(["create", "boot " + copy]);
        yield* expectProtected;
        return;
      }
      if (
        injected ||
        outcome === "keep-hold" ||
        outcome === "keep-manual" ||
        outcome === "keep-restart" ||
        outcome === "keep-replaced"
      ) {
        const original = yield* openCopy(service);
        const bind = yield* prepare(service, original);
        expect(Option.isSome(yield* bind)).toBe(true);
        const keep = service.close(target, { keepTestSimulator: true });
        if (outcome === "keep-manual") {
          yield* service.open(target);
          yield* keep;
          expect((yield* service.state).sessions).toMatchObject([{ deviceId: copy }]);
        } else {
          const failure = yield* Effect.flip(keep);
          if (
            outcome === "keep-before-rename" ||
            outcome === "keep-unknown" ||
            outcome === "keep-hold"
          ) {
            expect(failure.message).toContain(
              outcome === "keep-hold" ? "confirm the hold" : "not confirmed",
            );
            expect(yield* fs.exists(oldPath)).toBe(false);
            failReadback = false;
            const retained = yield* service.list;
            expect(retained.sessions[0]?.temporary).toBe(true);
            expect(retained.devices.find((d) => d.id === copy)?.temporary).toBe(true);
            expect(Option.isNone(yield* bind)).toBe(true);
            yield* Effect.flip(openCopy(service));
            yield* keep;
            if (injected) expect(detachWrites).toBe(3);
          } else {
            expect(failure.message).toContain(injected ? "storage sync" : "simulator was kept");
            const now = yield* service.state;
            expect(now.sessions).toHaveLength(1);
            expect(now.sessions[0]?.temporary).toBeUndefined();
            expect(now.devices.find((d) => d.id === copy)?.temporary).toBeUndefined();
            if (outcome === "keep-after-rename") {
              yield* denied;
              failSync = true;
              expect((yield* Effect.flip(keep)).message).toContain("storage sync");
              expect((yield* service.state).sessions[0]).toBe(now.sessions[0]);
              yield* keep;
              expect((yield* service.state).sessions).toEqual([]);
              expect(detachWrites).toBe(1);
            }
            if (outcome === "keep-replaced") {
              const prior = now.sessions[0]!;
              const manual = yield* service.open(target);
              const options = {
                expectedSession: prior,
                allowAgentShutdown: () => Effect.succeed(true),
              };
              yield* Effect.flip(service.close(target, options));
              yield* Effect.flip(service.close(target, { ...options, keepTestSimulator: true }));
              yield* Effect.flip(service.close(target, { ...options, expectedSession: manual }));
              yield* Effect.flip(keep);
              expect((yield* service.state).sessions[0]).toBe(manual);
            }
          }
        }
        expect(yield* fs.exists(oldPath)).toBe(false);
        expect(Option.isNone(yield* bind)).toBe(true);
        expect(decodeJson(yield* fs.readFileString(registryDir + "/registry.json"))).toMatchObject({
          entries: [],
        });
        const restarted = yield* start;
        expect(
          (yield* restarted.list).devices.find((d) => d.id === copy)?.temporary,
        ).toBeUndefined();
        yield* TestClock.adjust("25 hours");
        yield* restarted.retireTestSimulators;
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (
        outcome === "takeover-after-bind" ||
        outcome === "takeover-before-bind" ||
        outcome === "power-disagrees" ||
        outcome === "stop-incomplete" ||
        outcome === "keep-retry" ||
        outcome === "keep-power"
      ) {
        const original = yield* openCopy(service);
        const bind = yield* prepare(service, original);
        if (outcome !== "takeover-before-bind") {
          expect(Option.isSome(yield* bind)).toBe(true);
          expect(commands.size).toBe(1);
        }
        if (outcome === "keep-retry" || outcome === "keep-power") {
          const keep = service.close(target, { keepTestSimulator: true });
          expect((yield* Effect.flip(keep)).message).toContain("simulator was kept");
          const state = yield* service.state;
          expect(state.devices.find((d) => d.id === copy)?.temporary).toBeUndefined();
          expect(state.sessions).toHaveLength(1);
          expect(state.sessions[0]?.temporary).toBeUndefined();
          expect(
            decodeJson(yield* fs.readFileString(registryDir + "/registry.json")),
          ).toMatchObject({ entries: [] });
          expect(commands.size).toBe(0);
          expect(Option.isNone(yield* bind)).toBe(true);
          if (outcome === "keep-retry") yield* keep;
          else yield* service.close({ ...target, shutdown: true });
          expect(daemonCloses).toBe(2);
          expect(launcherCloses).toBe(0);
          expect((yield* service.state).sessions).toEqual([]);
          expect(booted.has(copy)).toBe(outcome === "keep-retry");
          const restarted = yield* start;
          expect(
            (yield* restarted.list).devices.find((d) => d.id === copy)?.temporary,
          ).toBeUndefined();
          yield* expectProtected;
          return;
        }
        if (outcome === "power-disagrees" || outcome === "stop-incomplete") {
          shell = { ...idle, pinnedAt: yield* DateTime.now };
          const stop =
            outcome === "power-disagrees"
              ? service.close({ ...target, shutdown: true })
              : service.shutdown(target);
          yield* Effect.flip(stop);
          expect(daemonCloses).toBe(1);
          expect((yield* service.state).sessions[0]).toBe(original);
          expect(booted.has(copy)).toBe(true);
          expect(commands.size).toBe(0);
          expect(Option.isNone(yield* bind)).toBe(true);
          expect(launcherCloses).toBe(0);
          const conflicted = yield* service.list;
          const row = conflicted.devices.find((d) => d.id === copy);
          if (outcome === "stop-incomplete") expect(row?.stale).toBe(true);
          else expect(row?.booted).toBe(false);
          expect(conflicted.sessions[0]).toBe(original);
          expect(booted.has(copy)).toBe(true);
          partial = false;
          yield* service.list;
          yield* stop;
          expect((yield* service.state).sessions).toEqual([]);
          expect(booted.has(copy)).toBe(false);
          expect(daemonCloses).toBe(1);
          expect(ordinaryCloses).toBe(0);
          shell = idle;
          yield* expectProtected;
          return;
        }
        const manual = yield* service.open(target);
        expect(daemonCloses).toBe(outcome === "takeover-after-bind" ? 1 : 0);
        expect(commands.size).toBe(0);
        expect(Option.isNone(yield* bind)).toBe(true);
        expect(Option.isNone(yield* service.agentLauncher({ ...target, targetArgs: [] }))).toBe(
          true,
        );
        expect((yield* service.state).sessions[0]).toBe(manual);
        expect(booted.has(copy)).toBe(true);
        yield* expectProtected;
        return;
      }
      if (outcome === "fresh-only" || outcome === "fresh-race") {
        const id = yield* service.allocateTestSimulator(input, "fresh");
        expect(id).toBe(copy);
        const fresh = service.open(target, { agentSession: true, testSimulator: "fresh" });
        if (outcome === "fresh-race") {
          yield* openCopy(service);
          yield* fs.writeFileString(database, "changed");
          expect((yield* Effect.flip(fresh)).message).toContain("fresh start");
          expect(yield* fs.readFileString(database)).toBe("changed");
        } else expect((yield* fresh).deviceId).toBe(copy);
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (outcome === "user-start" || outcome === "user-stop" || outcome === "user-takeover") {
        if (outcome === "user-takeover") yield* openCopy(service);
        else yield* service.allocateTestSimulator(input, "reuse");
        const manual = yield* service.open(target);
        expect(manual.temporary).toBe(true);
        yield* Effect.flip(openCopy(service));
        shell = { ...idle, settledOverride: "settled" };
        yield* service.close(target, { shutdownExclusiveAgentBoot: true, expectedSession: manual });
        expect((yield* service.state).sessions).toEqual([manual]);
        expect(booted.has(copy)).toBe(true);
        yield* Effect.flip(
          service.close(
            { ...target, shutdown: true },
            { releaseTestSimulator: true, expectedSession: manual },
          ),
        );
        shell = { ...idle, pinnedAt: yield* DateTime.now };
        if (outcome === "user-stop") yield* service.shutdown(target);
        else yield* service.close({ ...target, shutdown: true });
        expect((yield* service.state).sessions).toEqual([]);
        expect(booted.has(copy)).toBe(false);
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        shell = idle;
        const persisted = yield* fs.readFileString(registryDir + "/registry.json");
        expect(decodeJson(persisted)).toMatchObject({
          entries: [{ copy: { userHeld: true, release: null } }],
        });
        yield* Effect.flip(openCopy(yield* start));
        yield* expectProtected;
        return;
      }
      if (outcome === "lease-upgrade" || outcome === "lease-replaced") {
        yield* Effect.gen(function* () {
          const resources = yield* Resources.OrchestratorResources;
          const caller = liveThreadShell(threadId);
          const reserve = (id: string) =>
            resources.update(
              caller,
              {
                action: "reserve",
                kind: "device",
                hostId: input.hostId,
                targets: [id],
              },
              true,
            );
          const cleanup = (leaseId: string) =>
            resources.update(caller, { action: "release", leaseId, cleanup: true }, true);
          const reference = (yield* service.list).devices.find((row) => row.id === source)!;
          const refLease = yield* reserve(source);
          if (refLease.status !== "reserved") throw new Error("expected reference lease");
          const open = resources.openDevice(threadId, reference, undefined, "reuse");
          expect((yield* open).deviceId).toBe(copy);
          yield* cleanup(refLease.leaseId);
          expect(booted.has(copy)).toBe(true);
          const lease = yield* reserve(copy);
          if (lease.status !== "reserved") throw new Error("expected copy lease");
          yield* open;
          expect(yield* reserve(copy)).toMatchObject({ leaseId: lease.leaseId });
          yield* Effect.flip(cleanup("wrong"));
          if (outcome === "lease-replaced") {
            yield* TestClock.adjust("61 minutes");
            yield* Effect.flip(cleanup(lease.leaseId));
            const replacement = yield* reserve(copy);
            if (replacement.status !== "reserved") throw new Error("expected renewed lease");
            expect(replacement.leaseId).not.toBe(lease.leaseId);
            yield* Effect.flip(open);
            expect(booted.has(copy)).toBe(true);
            yield* service.close(target);
            yield* open;
            yield* cleanup(replacement.leaseId);
          } else yield* cleanup(lease.leaseId);
          expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
          expect((yield* service.state).sessions).toEqual([]);
        }).pipe(
          Effect.provideService(DeviceService.DeviceService, service),
          Effect.provide(
            Layer.merge(
              Resources.layer.pipe(Layer.provide([liveThreadsLayer, layerIdleHost])),
              layerVirtualMachines,
            ),
          ),
        );
        yield* expectProtected;
        return;
      }
      if (outcome === "attach-failed") {
        yield* Effect.flip(openCopy(service));
        expect((yield* openCopy(service)).deviceId).toBe(copy);
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      const sessions = yield* Effect.all([openCopy(service), openCopy(service)], {
        concurrency: 2,
      });
      expect(sessions.map((session) => session.deviceId)).toEqual([copy, copy]);
      expect(mutations).toEqual(["create", "boot " + copy]);
      yield* Effect.flip(openCopy(service, "fresh"));
      yield* Effect.flip(
        service.open({ ...input, threadId: ThreadId.make("other"), deviceId: copy }),
      );
      if (outcome === "outside-boot") {
        yield* service.close(target);
        booted.delete(copy);
        boot = "2026-12-01T02:04:05Z";
        yield* Effect.flip(openCopy(yield* start));
        yield* expectProtected;
        return;
      }
      if (outcome === "gone-session") {
        const restarted = yield* start;
        yield* Effect.flip(
          restarted.close(
            { ...target, shutdown: true },
            { allowAgentShutdown: () => Effect.succeed(true) },
          ),
        );
        const sourceMiss = yield* Effect.flip(restarted.close({ ...input, shutdown: true }));
        expect(sourceMiss.message).toContain("no shutdown was attempted");
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (outcome === "panel-close") {
        yield* service.close(target);
        expect((yield* openCopy(service)).deviceId).toBe(copy);
        expect(mutations).toEqual(["create", "boot " + copy]);
      }
      if (outcome === "partial") {
        partial = true;
        const state = yield* service.list;
        expect(state.devices.find((row) => row.id === copy)?.stale).toBe(true);
        yield* Effect.flip(service.open(target));
        yield* Effect.flip(openCopy(service));
        partial = false;
      }
      if (outcome === "lease-cleanup") {
        shell = { ...idle, settledOverride: "settled" };
        yield* Effect.flip(
          service.close(target, { expectedLeaseId: "wrong", shutdownExclusiveAgentBoot: true }),
        );
        expect(booted.has(copy)).toBe(true);
        yield* service.close(target, {
          expectedLeaseId: "lease",
          shutdownExclusiveAgentBoot: true,
        });
        expect(booted.has(copy)).toBe(false);
        yield* TestClock.adjust("25 hours");
        yield* (yield* start).retireTestSimulators;
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        return;
      }
      if (outcome === "bulk") {
        yield* service.close({ threadId, shutdown: true });
        yield* TestClock.adjust("25 hours");
        yield* (yield* start).retireTestSimulators;
        expect(inventory.has(copy)).toBe(true);
        return;
      }
      const current = (yield* service.state).sessions[0]!;
      const stale = sessions.find((session) => session !== current)!;
      yield* Effect.flip(
        service.close(
          { ...target, shutdown: true },
          { releaseTestSimulator: true, expectedSession: stale },
        ),
      );
      expect(booted.has(copy)).toBe(true);
      const close = service.close(
        { ...target, shutdown: true },
        { releaseTestSimulator: true, expectedSession: current },
      );
      shell = {
        ...idle,
        pendingBackgroundTasks: [{ kind: "command", taskId: "build", description: "Build" }],
      };
      yield* Effect.flip(close);
      expect(booted.has(copy)).toBe(true);
      shell = idle;
      if (outcome === "run-during-teardown") {
        expect(Option.isSome(yield* yield* prepare(service, current))).toBe(true);
        yield* Effect.flip(close);
        expect(booted.has(copy)).toBe(true);
        expect((yield* service.state).sessions).toEqual([current]);
        shell = idle;
        yield* expectProtected;
        return;
      }
      if (outcome === "external-boot" || outcome === "paired-before-close") {
        if (outcome === "external-boot") boot = "2026-12-01T02:03:04Z";
        yield* Effect.flip(close);
        expect(mutations).toEqual(["create", "boot " + copy]);
        return;
      }
      if (
        outcome === "event-during-save" ||
        outcome === "interrupted-save" ||
        outcome === "failed-stage" ||
        outcome.endsWith("-activation") ||
        outcome.endsWith("-directory-sync")
      ) {
        if (outcome.startsWith("interrupted-")) {
          const result = yield* Fiber.await(yield* Effect.forkChild(close));
          expect(Exit.hasInterrupts(result)).toBe(true);
        } else {
          expect((yield* Effect.flip(close)).message).toContain("release could not be confirmed");
        }
        const staged = !outcome.endsWith("-activation") && !outcome.endsWith("-directory-sync");
        expect(releaseWrites).toBe(staged ? 1 : 2);
        const registry = decodeJson(yield* fs.readFileString(registryDir + "/registry.json"));
        expect(registry).toMatchObject({
          entries: [
            {
              copy: {
                release: { receipt: expect.any(String), ...(staged ? { suspended: true } : {}) },
              },
            },
          ],
        });
        expect(yield* fs.exists(registryDir + "/" + copy + ".release")).toBe(false);
        yield* expectProtected;
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        return;
      }
      if (outcome.endsWith("-during-release") || outcome === "busy-after-shutdown") {
        expect((yield* Effect.flip(close)).message).toContain("release could not be confirmed");
        shell = idle;
        yield* settings.updateSettings({ enableAgentDeviceAccess: true });
        yield* TestClock.adjust("25 hours");
        yield* service.retireTestSimulators;
        expect(inventory.has(copy)).toBe(true);
        return;
      }
      if (outcome === "incomplete-shutdown" || outcome === "shutdown-failed") {
        expect((yield* Effect.flip(close)).message).toContain("release could not be confirmed");
        expect((yield* service.state).sessions).toEqual([]);
        failList = false;
        expect((yield* openCopy(service)).deviceId).toBe(copy);
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy, "boot " + copy]);
        return;
      }
      if (outcome === "settled") {
        shell = { ...idle, settledOverride: "settled" };
        yield* service.close(target, {
          shutdownExclusiveAgentBoot: true,
          expectedSession: current,
        });
      } else yield* close;
      expect(mutations.at(-1)).toBe("shutdown " + copy);
      released = true;
      if (outcome === "released-agent-reuse" || twoExpired) {
        const registry = registryDir + "/registry.json";
        const evidence = (id: string, owner: ThreadId) =>
          Effect.gen(function* () {
            const directory = root + "/" + id;
            const stat = yield* fs.stat(directory);
            const identity = [
              directory,
              stat.dev,
              Option.getOrThrow(stat.ino),
              +Option.getOrThrow(stat.birthtime),
            ].join(":");
            const reservation = yield* fs.readFileString(registryDir + "/" + id);
            const receipt = yield* fs.readFileString(registryDir + "/" + id + ".release");
            expect(booted.has(id)).toBe(false);
            expect(yield* fs.exists(registryDir + "/" + id + ".claim")).toBe(false);
            return { threadId: owner, reservation, copy: { id, identity, release: { receipt } } };
          });
        const first = yield* evidence(copy, threadId);
        const firstEffects = ["create", "boot " + copy, "shutdown " + copy];
        expect(mutations).toEqual(firstEffects);
        expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({ entries: [first] });
        if (outcome === "released-agent-reuse") {
          const access = registryDir + "/launcher-access";
          const previous = yield* fs.readFileString(access);
          yield* fs.rename(access, access + ".prior");
          const active = yield* start;
          const reopened = yield* openCopy(active);
          expect(reopened).toMatchObject({ ...target, temporary: true });
          expect((yield* active.state).sessions[0]).toBe(reopened);
          const grant = yield* fs.readFileString(access);
          expect(grant).not.toBe(previous);
          const bound = yield* yield* prepare(active, reopened);
          expect(bound).toEqual(Option.some(oldPath));
          expect(commands.has(issued)).toBe(true);
          expect(grants).toEqual([grant]);
          expect(decodeJson(yield* fs.readFileString(claimFile))).toEqual({
            id: copy,
            owner: threadId,
            daemon,
          });
          const consumed = { ...first, copy: { ...first.copy, release: null } };
          expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({
            entries: [consumed],
          });
          yield* checkTools(active, true);
          yield* TestClock.adjust("25 hours");
          yield* active.retireTestSimulators;
          expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({
            entries: [consumed],
          });
          expect((yield* active.state).sessions[0]).toBe(reopened);
          expect([...inventory.keys()]).toEqual([source, copy]);
          expect(mutations).toEqual([...firstEffects, "boot " + copy]);
          return;
        }
        yield* fs.makeDirectory(root + "/" + bindId);
        yield* fs.writeFileString(root + "/" + bindId + "/device.plist", "second");
        const secondInput = { ...input, threadId: binder };
        expect(yield* service.allocateTestSimulator(secondInput, "reuse")).toBe(bindId);
        const secondTarget = { ...secondInput, deviceId: bindId };
        const secondSession = yield* service.open(secondTarget, {
          agentSession: true,
          testSimulator: "reuse",
        });
        yield* service.close(
          { ...secondTarget, shutdown: true },
          {
            releaseTestSimulator: true,
            expectedSession: secondSession,
          },
        );
        const second = yield* evidence(bindId, binder);
        const before = [...firstEffects, "create", "boot " + bindId, "shutdown " + bindId];
        expect(mutations).toEqual(before);
        expect(second.reservation).not.toBe(first.reservation);
        expect(second.copy.release.receipt).not.toBe(first.copy.release.receipt);
        expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({
          entries: [first, second],
        });
        if (outcome === "two-expired-pending")
          yield* fs.writeFileString(detachIntent, first.reservation);
        const active = yield* start;
        yield* TestClock.adjust("25 hours");
        unreadableIntent = outcome === "two-expired-unreadable";
        const failures = failedIntentReads;
        yield* active.retireTestSimulators;
        if (unreadableIntent) expect(failedIntentReads).toBeGreaterThan(failures);
        const both = outcome === "two-expired-clear";
        expect(mutations).toEqual([
          ...before,
          ...(both ? ["delete " + copy] : []),
          "delete " + bindId,
        ]);
        expect([...inventory.keys()]).toEqual(both ? [source] : [source, copy]);
        expect(decodeJson(yield* fs.readFileString(registry))).toMatchObject({
          entries: both ? [] : [first],
        });
        expect(yield* fs.exists(registryDir + "/" + bindId)).toBe(false);
        expect(yield* fs.exists(registryDir + "/" + bindId + ".release")).toBe(false);
        if (both) {
          expect(yield* fs.exists(registryDir + "/" + copy)).toBe(false);
          expect(yield* fs.exists(registryDir + "/" + copy + ".release")).toBe(false);
        } else {
          expect(yield* evidence(copy, threadId)).toEqual(first);
          if (!unreadableIntent)
            expect(yield* fs.readFileString(detachIntent)).toBe(first.reservation);
        }
        return;
      }
      if (
        outcome === "intent-restart" ||
        outcome === "intent-at-commit" ||
        outcome === "intent-neighbor"
      ) {
        const file = registryDir + "/registry.json";
        const marker = registryDir + "/" + copy;
        const access = registryDir + "/launcher-access";
        const neighbor = registryDir + "/" + orphanId + ".detaching";
        const nonce = yield* fs.readFileString(marker);
        const receipt = yield* fs.readFileString(marker + ".release");
        const original = yield* fs.readFileString(file);
        const guest = yield* fs.readFileString(database);
        const baseline = [...mutations];
        const counts = closeCounts();
        expect(decodeJson(original)).toMatchObject({
          entries: [{ reservation: nonce, copy: { id: copy, release: { receipt } } }],
        });
        expect(booted.has(copy)).toBe(false);
        expect(yield* fs.exists(claimFile)).toBe(false);
        // Start without a shared access grant so even an attempted issue is visible.
        yield* fs.rename(access, access + ".prior");
        if (outcome === "intent-restart") yield* fs.writeFileString(detachIntent, nonce);
        if (outcome === "intent-neighbor") yield* fs.writeFileString(neighbor, orphanId);
        const active = yield* start;
        yield* TestClock.adjust("25 hours");
        const refused = Effect.gen(function* () {
          yield* Effect.flip(active.allocateTestSimulator(input, "reuse"));
          const until = DateTime.toEpochMillis(yield* DateTime.now) + 3_600_000;
          expect(yield* active.reserveTestSimulator(copy, threadId, until)).toBe(false);
          yield* Effect.flip(active.open(target, { agentSession: true, testSimulator: "reuse" }));
          yield* Effect.flip(active.open(target, { agentSession: true }));
          expect(yield* fs.exists(access)).toBe(false);
          expect(yield* fs.exists(claimFile)).toBe(false);
          expect((yield* active.state).sessions).toEqual([]);
          expect(mutations).toEqual(baseline);
          expect(closeCounts()).toEqual(counts);
        });
        if (outcome === "intent-neighbor") {
          unreadableIntent = true;
          yield* refused;
          yield* active.retireTestSimulators;
          expect(yield* fs.readFileString(file)).toBe(original);
          expect(mutations).toEqual(baseline);
          unreadableIntent = false;
          expect(yield* active.allocateTestSimulator(input, "reuse")).toBe(copy);
          yield* active.retireTestSimulators;
          expect(mutations).toEqual([...baseline, "delete " + copy]);
          expect(yield* fs.readFileString(neighbor)).toBe(orphanId);
          expect([...inventory.keys()]).toEqual([source]);
          return;
        }
        yield* active.retireTestSimulators;
        expect(retirementProbes).toBe(outcome === "intent-restart" ? 0 : 2);
        expect(yield* fs.readFileString(detachIntent)).toBe(nonce);
        if (outcome === "intent-restart") expect(yield* fs.readFileString(file)).toBe(original);
        else
          expect(decodeJson(yield* fs.readFileString(file))).toMatchObject({
            entries: [{ copy: { release: { receipt } } }],
          });
        yield* refused;
        yield* (yield* start).retireTestSimulators;
        expect(yield* fs.readFileString(database)).toBe(guest);
        expect(yield* fs.readFileString(marker + ".release")).toBe(receipt);
        expect(yield* fs.readFileString(marker)).toBe(nonce);
        expect(mutations).toEqual(baseline);
        yield* active.close(target, { keepTestSimulator: true });
        expect(yield* fs.exists(detachIntent)).toBe(false);
        expect(decodeJson(yield* fs.readFileString(file))).toMatchObject({ entries: [] });
        expect(inventory.has(copy)).toBe(true);
        expect(mutations).toEqual(baseline);
        return;
      }
      if (
        outcome === "released-no-boot" ||
        outcome === "released-restart" ||
        outcome === "released-write-fails" ||
        outcome === "keep-parent-sync" ||
        outcome === "released-readback-sync"
      ) {
        const file = registryDir + "/registry.json";
        const marker = registryDir + "/" + copy;
        const receipt = marker + ".release";
        const prior = yield* fs.readFileString(file);
        const proof = yield* fs.readFileString(receipt);
        const identity = yield* fs.readFileString(marker);
        const guest = yield* fs.readFileString(database);
        const changes = [...mutations];
        expect(decodeJson(prior)).toMatchObject({
          entries: [{ copy: { release: { receipt: proof } } }],
        });
        if (outcome === "keep-parent-sync" || outcome === "released-readback-sync") {
          permissionFailure = outcome === "keep-parent-sync";
          rejectedSyncs = 1;
          skipSyncs = permissionFailure ? 0 : 1;
          if (permissionFailure)
            yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
          else yield* Effect.flip(service.open({ ...target, boot: false }));
          expect(rejectedSyncs).toBe(0);
          expect((yield* service.state).sessions).toEqual([]);
          expect(decodeJson(yield* fs.readFileString(file))).toMatchObject({
            entries: [{ copy: { userHeld: true, release: null } }],
          });
          const restarted = yield* start;
          rejectedSyncs = 1;
          const retry = restarted.open({ ...target, boot: false });
          yield* Effect.flip(retry);
          expect((yield* restarted.state).sessions).toEqual([]);
          yield* TestClock.adjust("25 hours");
          yield* restarted.retireTestSimulators;
          expect(yield* fs.readFileString(database)).toBe(guest);
          expect(yield* fs.readFileString(marker)).toBe(identity);
          expect(yield* fs.readFileString(receipt)).toBe(proof);
          expect((yield* retry).deviceId).toBe(copy);
          expect(mutations).toEqual(changes);
          return;
        }
        refuseHold = true;
        const failure = yield* Effect.flip(service.close(target, { keepTestSimulator: true }));
        expect(failure.message).toContain("hold on disk");
        expect(yield* fs.readFileString(file)).toBe(prior);
        const active = outcome === "released-restart" ? yield* start : service;
        const openStopped = active.open({ ...target, boot: false });
        if (outcome === "released-write-fails") {
          yield* Effect.flip(openStopped);
          expect((yield* active.state).sessions).toEqual([]);
          expect(yield* fs.readFileString(file)).toBe(prior);
        }
        refuseHold = false;
        if (outcome === "released-write-fails") {
          failSync = true;
          yield* Effect.flip(openStopped);
          expect((yield* active.state).sessions).toEqual([]);
          expect(booted.has(copy)).toBe(false);
        }
        const manual = yield* openStopped;
        expect((yield* active.state).sessions[0]).toBe(manual);
        expect(booted.has(copy)).toBe(false);
        const persisted = yield* fs.readFileString(file);
        expect(decodeJson(persisted)).toMatchObject({
          entries: [{ copy: { userHeld: true, release: null } }],
        });
        const after = yield* start;
        yield* TestClock.adjust("25 hours");
        yield* after.retireTestSimulators;
        expect(yield* fs.readFileString(file)).toBe(persisted);
        expect(yield* fs.readFileString(marker)).toBe(identity);
        expect(yield* fs.readFileString(receipt)).toBe(proof);
        expect(yield* fs.readFileString(database)).toBe(guest);
        expect(mutations).toEqual(changes);
        return;
      }
      if (outcome === "orphan-after-delete") {
        yield* TestClock.adjust("25 hours");
        yield* service.retireTestSimulators;
        expect(interruptedDelete).toBe(true);
        interruptedDelete = false;
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy, "delete " + copy]);
        yield* recoverOrphans;
        return;
      }
      if (outcome === "failed-delete") {
        const attempts = ["create", "boot " + copy, "shutdown " + copy];
        yield* TestClock.adjust("25 hours");
        yield* service.retireTestSimulators;
        expect(mutations).toEqual([...attempts, "delete " + copy]);
        expect(inventory.has(copy)).toBe(true);
        yield* (yield* start).retireTestSimulators;
        expect(mutations).toEqual([...attempts, "delete " + copy, "delete " + copy]);
        expect([...inventory.keys()]).toEqual([source]);
        return;
      }
      if (outcome === "lost-receipt") {
        yield* fs.writeFileString(registryDir + "/" + copy + ".release", "different release");
        yield* expectProtected;
        return;
      }
      if (outcome === "lease-restart") {
        yield* TestClock.adjust("25 hours");
        const until = DateTime.toEpochMillis(yield* DateTime.now) + 3_600_000;
        expect(yield* service.reserveTestSimulator(copy, threadId, until)).toBe(true);
        const restarted = yield* start;
        yield* restarted.retireTestSimulators;
        expect(inventory.has(copy)).toBe(true);
        yield* TestClock.adjust("61 minutes");
        yield* restarted.retireTestSimulators;
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy, "delete " + copy]);
        return;
      }
      if (outcome.endsWith("-owner")) {
        if (outcome === "moved-owner") shell = { ...idle, projectId: ProjectId.make("other") };
        yield* expectProtected;
        const restarted = yield* start;
        const retain = restarted.iosSimulator({
          type: "retain",
          hostId: target.hostId,
          deviceId: copy,
        });
        const row = (yield* restarted.list).devices.find((item) => item.id === copy);
        if (outcome === "deleted-owner" || outcome === "moved-owner") {
          expect(row?.orphaned).toBe(true);
          yield* retain;
          expect(
            (yield* restarted.state).devices.find((item) => item.id === copy)?.temporary,
          ).toBeUndefined();
          expect(
            decodeJson(yield* fs.readFileString(registryDir + "/registry.json")),
          ).toMatchObject({ entries: [] });
        } else {
          expect(row?.orphaned).toBeUndefined();
          yield* Effect.flip(retain);
          expect(row?.temporary).toBe(true);
        }
        yield* expectProtected;
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        return;
      }
      const registry = root + "/test-simulators/registry.json";
      if (outcome === "missing-registry") yield* fs.remove(registry);
      if (outcome === "old-registry")
        yield* fs.writeFileString(registry, '{"version":0,"entries":[]}');
      if (outcome === "malformed-registry")
        yield* fs.writeFileString(registry, '{"version":1,"entries":[{}]}');
      const restarted = yield* start;
      if (outcome.endsWith("-registry")) {
        yield* Effect.flip(openCopy(restarted));
        yield* Effect.flip(restarted.open(target));
        expect((yield* restarted.open({ ...input, boot: false })).deviceId).toBe(source);
        yield* TestClock.adjust("25 hours");
        yield* Effect.flip(restarted.retireTestSimulators);
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        return;
      }
      if (outcome === "missing-runtime") yield* Effect.flip(openCopy(restarted));
      yield* restarted.retireTestSimulators;
      if (outcome === "replaced-directory") {
        const tree = root + "/" + copy;
        yield* fs.rename(tree, tree + "-original");
        yield* fs.makeDirectory(tree + "/data", { recursive: true });
        yield* fs.writeFileString(tree + "/device.plist", "fixture");
        const replacement = (yield* restarted.list).devices.find((row) => row.id === copy);
        expect(replacement?.temporary).toBeUndefined();
        expect(replacement?.stale).toBe(true);
        yield* Effect.flip(restarted.open(target));
      }
      if (outcome === "keep") {
        yield* Effect.flip(
          restarted.iosSimulator({ type: "retain", hostId: input.hostId, deviceId: copy }),
        );
        for (const operation of [
          { type: "rename", name: "Renamed" },
          { type: "erase" },
          { type: "delete" },
        ] as const) {
          expect(
            yield* Effect.flip(
              restarted.iosSimulator({ ...operation, hostId: input.hostId, deviceId: copy }),
            ),
          ).toMatchObject({ operation: "management of a temporary simulator" });
        }
        expect((yield* restarted.list).devices.find((row) => row.id === copy)?.temporary).toBe(
          true,
        );
        yield* Effect.flip(
          restarted.close(
            { ...target, threadId: ThreadId.make("other") },
            { keepTestSimulator: true },
          ),
        );
        yield* restarted.close(target, { keepTestSimulator: true });
        expect(
          (yield* restarted.state).devices.find((row) => row.id === copy)?.temporary,
        ).toBeUndefined();
        expect(
          (yield* restarted.list).devices.find((row) => row.id === copy)?.temporary,
        ).toBeUndefined();
      }
      if (outcome === "modified") {
        const tree = root + "/" + copy;
        expect(yield* TestSimulators.fingerprint(tree, boot, 3)).toBeUndefined();
        expect(yield* TestSimulators.fingerprint(tree, boot, 4, 0)).toBeUndefined();
        expect(yield* TestSimulators.fingerprint(tree, boot, 4)).toMatch(/^[a-f0-9]{64}$/);
        yield* fs.writeFileString(database, "edited");
      }
      if (outcome === "reboot") booted.add(copy);
      yield* TestClock.adjust("25 hours");
      if (!["retire", "settled", "panel-close", "partial"].includes(outcome)) {
        yield* restarted.retireTestSimulators;
        if (outcome === "modified" || outcome.endsWith("-during-retirement")) {
          expect(retirementProbes).toBe(outcome === "modified" ? 1 : 2);
          const attempts = ["create", "boot " + copy, "shutdown " + copy];
          expect(mutations).toEqual(attempts);
          shell = idle;
          yield* settings.updateSettings({ enableAgentDeviceAccess: true });
          yield* (yield* start).retireTestSimulators;
          const edited = outcome === "modified" || outcome === "changed-during-retirement";
          expect(mutations).toEqual(edited ? attempts : [...attempts, "delete " + copy]);
          return;
        }
        expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy]);
        return;
      }
      const until = DateTime.toEpochMillis(yield* DateTime.now) + 3_600_000;
      expect(yield* restarted.reserveTestSimulator(copy, ThreadId.make("other"), until)).toBe(
        false,
      );
      expect(yield* restarted.reserveTestSimulator(copy, threadId, until)).toBe(true);
      yield* restarted.retireTestSimulators;
      expect(inventory.has(copy)).toBe(true);
      yield* TestClock.adjust("61 minutes");
      shell = { ...idle, status: "interrupted" };
      yield* restarted.retireTestSimulators;
      shell = { ...idle, latestRunStopRequested: true };
      yield* restarted.retireTestSimulators;
      shell = { ...idle, activeRunId: liveThreadShell(threadId).activeRunId };
      yield* restarted.retireTestSimulators;
      shell = { ...idle, pinnedAt: yield* DateTime.now };
      yield* restarted.retireTestSimulators;
      shell = { ...idle, pendingDecisionCount: 1 };
      yield* restarted.retireTestSimulators;
      shell = { ...idle, pendingBackgroundTasks: [{ kind: "background_task", taskId: "check" }] };
      yield* restarted.retireTestSimulators;
      shell = idle;
      failList = true;
      yield* restarted.retireTestSimulators;
      failList = false;
      expect(inventory.size).toBe(2);
      yield* restarted.retireTestSimulators;
      expect(mutations).toEqual(["create", "boot " + copy, "shutdown " + copy, "delete " + copy]);
      expect([...inventory.keys()]).toEqual([source]);
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest("/home/user/acme/app", { prefix: "ccode-simulator-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );
  const withHosts = <A, E>(
    hosts: ReadonlyArray<DeviceHost.DeviceHost["Service"]>,
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
    settings: Parameters<typeof ServerSettings.layerTest>[0] = { enableDeviceSupport: true },
  ) =>
    Effect.gen(function* () {
      const service = yield* DeviceService.makeWithHosts(
        new Map(hosts.map((host) => [host.id, host] as const)),
      ).pipe(Effect.provide(NodeCrypto.layer));
      return yield* test(service);
    }).pipe(Effect.provide(ServerSettings.layerTest(settings)), Effect.scoped);
  // An Android AVD name, like Pixel_10 here, can exist on two hosts.
  const withTwoHosts = <A, E>(
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
  ) =>
    withHosts(
      [listingHost(thisMachine, ["Pixel_10"]), listingHost(macMini, ["MAC-UDID", "Pixel_10"])],
      (service) => service.list.pipe(Effect.flatMap(() => test(service))),
    );
  const open = (
    service: DeviceService.DeviceService["Service"],
    hostId: string,
    deviceId: string,
    thread = threadId,
  ) =>
    service.open({
      threadId: thread,
      hostId,
      deviceId: DeviceId.make(deviceId),
      platform: deviceId.startsWith("Pixel") ? "android" : "ios",
    });

  it.effect("finds a device id that exists only on another host", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const located = yield* service.locateDevice({ deviceId: DeviceId.make("MAC-UDID") });
        expect(Option.getOrUndefined(located)).toMatchObject({
          hostId: "mac-mini",
          id: "MAC-UDID",
        });
      }),
    ),
  );

  it.effect("refuses a device id that exists on two hosts and names both", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const error = yield* service
          .locateDevice({ deviceId: DeviceId.make("Pixel_10") })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "DeviceHostAmbiguousError", deviceId: "Pixel_10" });
        expect(error.hosts).toHaveLength(2);
        expect(error.hosts).toEqual(expect.arrayContaining([thisMachine, macMini]));
      }),
    ),
  );

  it.effect(
    "finds a running emulator by the AVD name it was opened with on local and remote hosts",
    () =>
      withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }]),
          listingHost(macMini, [{ id: "emulator-5556", name: "Remote_Fold" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({ deviceId: DeviceId.make("Medium_Phone") }),
              ),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({
                  deviceId: DeviceId.make("Remote_Fold"),
                  hostId: "mac-mini",
                }),
              ),
            ).toMatchObject({ hostId: "mac-mini", id: "emulator-5556" });
          }),
      ),
  );

  it.effect("opens a running emulator by its AVD name when it booted before open refreshed", () =>
    withHosts(
      [listingHost(macMini, [{ id: "emulator-5554", name: "T3_Agent_Fold_API37" }])],
      (service) =>
        Effect.gen(function* () {
          const opened = yield* service.open({
            threadId,
            hostId: "mac-mini",
            deviceId: DeviceId.make("T3_Agent_Fold_API37"),
            platform: "android",
          });
          expect(opened).toMatchObject({
            hostId: "mac-mini",
            deviceId: "emulator-5554",
            platform: "android",
          });
        }),
    ),
  );

  it.effect("does not guess between two emulators running the same AVD", () =>
    withHosts(
      [
        listingHost(thisMachine, [
          { id: "emulator-5554", name: "Medium_Phone" },
          { id: "emulator-5556", name: "Medium_Phone" },
        ]),
        listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          const deviceId = DeviceId.make("Medium_Phone");
          expect(yield* service.locateDevice({ deviceId }).pipe(Effect.flip)).toMatchObject({
            _tag: "DeviceHostAmbiguousError",
          });
          expect(yield* service.locateDevice({ deviceId, hostId: LOCAL_DEVICE_HOST_ID })).toEqual(
            Option.none(),
          );
          expect(
            Option.getOrUndefined(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })),
          ).toMatchObject({ hostId: "mac-mini", id: "emulator-5554" });
          expect(
            yield* service
              .open({
                threadId,
                hostId: LOCAL_DEVICE_HOST_ID,
                deviceId,
                platform: "android",
              })
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "DeviceNotFoundError" });
        }),
    ),
  );

  it.effect("prefers a listed id to another host's emulator running that AVD", () =>
    withHosts(
      [
        listingHost(thisMachine, [{ id: "Medium_Phone", name: "Medium_Phone" }]),
        listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          const deviceId = DeviceId.make("Medium_Phone");
          expect(Option.getOrUndefined(yield* service.locateDevice({ deviceId }))).toMatchObject({
            hostId: LOCAL_DEVICE_HOST_ID,
            id: "Medium_Phone",
          });
          expect(
            Option.getOrUndefined(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })),
          ).toMatchObject({ hostId: "mac-mini", id: "emulator-5554" });
        }),
    ),
  );

  it.effect(
    "reports a failed device list before matching another host or an AVD name, even after a readiness check",
    () => {
      let listed = false;
      return withHosts(
        [
          listingHost(thisMachine, ["ios-copy", { id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              Effect.suspend(() => {
                if (!listed) {
                  listed = true;
                  return defaultList;
                }
                return Effect.fail(
                  new DeviceOperationError({
                    operation: "list devices",
                    reason: "request_failed",
                    cause: null,
                  }),
                );
              }),
          }),
          listingHost(macMini, ["MAC-UDID", { id: "emulator-5554", name: "Medium_Phone" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            yield* service.list;
            yield* Effect.flip(
              service.shutdown({ hostId: thisMachine.id, deviceId: "ios-copy", platform: "ios" }),
            );
            // A successful readiness check without a new listing must not erase the failed listing.
            yield* service.readiness(LOCAL_DEVICE_HOST_ID);
            for (const input of [
              { deviceId: DeviceId.make("MAC-UDID"), hostId: LOCAL_DEVICE_HOST_ID },
              { deviceId: DeviceId.make("Medium_Phone") },
            ]) {
              expect(yield* service.locateDevice(input).pipe(Effect.flip)).toMatchObject({
                _tag: "DeviceListFailedError",
                hosts: [{ id: LOCAL_DEVICE_HOST_ID }],
              });
            }
          }),
      );
    },
  );

  it.effect("does not treat an agent-readiness failure as a failed device listing", () =>
    withHosts(
      [
        listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
          ensureAgentReady: () =>
            Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: LOCAL_DEVICE_HOST_ID,
                step: "agent",
                cause: new Error("agent daemon down"),
              }),
            ),
        }),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          yield* service.agentReadinessIfSupported(LOCAL_DEVICE_HOST_ID).pipe(Effect.ignore);
          yield* service.retryHost(LOCAL_DEVICE_HOST_ID);
          expect(
            Option.getOrUndefined(
              yield* service.locateDevice({ deviceId: DeviceId.make("Medium_Phone") }),
            ),
          ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
        }),
      { enableDeviceSupport: true, enableAgentDeviceAccess: true },
    ),
  );

  it.effect(
    "records listing failures from open and preserves them if agent configuration fails",
    () => {
      let failList = false;
      return withHosts(
        [
          listingHost(thisMachine, [], {
            list: (defaultList) =>
              Effect.suspend(() =>
                failList
                  ? Effect.fail(
                      new DeviceOperationError({
                        operation: "list",
                        reason: "request_failed",
                        cause: null,
                      }),
                    )
                  : defaultList,
              ),
            ensureAgentReady: () =>
              Effect.fail(
                new DeviceHost.DeviceHostError({
                  hostId: LOCAL_DEVICE_HOST_ID,
                  step: "agent",
                  cause: new Error("agent daemon down"),
                }),
              ),
          }),
          listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            failList = true;
            expect(
              yield* service
                .open({
                  threadId,
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: DeviceId.make("Medium_Phone"),
                  platform: "android",
                })
                .pipe(Effect.flip),
            ).toMatchObject({ _tag: "DeviceOperationError", operation: "list" });
            yield* service.configure({ agentAccessEnabled: true }).pipe(Effect.ignore);
            expect(
              yield* service
                .locateDevice({ deviceId: DeviceId.make("Medium_Phone") })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: [{ id: LOCAL_DEVICE_HOST_ID }],
            });
          }),
      );
    },
  );

  it.effect(
    "finds a running Android AVD when only iOS discovery is incomplete, and still guards true misses and Android failures",
    () =>
      withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              defaultList.pipe(
                Effect.map((result) => ({
                  ...result,
                  detail: simctlMessage,
                  incompletePlatforms: ["ios"] as const,
                })),
              ),
          }),
          listingHost(macMini, [], {
            list: () =>
              Effect.succeed({
                devices: [],
                detail: undefined,
                androidDiscoveryIncomplete: true,
              }),
          }),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({
                  deviceId: DeviceId.make("Medium_Phone"),
                  hostId: LOCAL_DEVICE_HOST_ID,
                }),
              ),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
            expect(
              yield* service
                .locateDevice({
                  deviceId: DeviceId.make("Missing_iPhone"),
                  hostId: LOCAL_DEVICE_HOST_ID,
                })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: [{ id: LOCAL_DEVICE_HOST_ID, detail: simctlMessage }],
            });
            expect(
              yield* service
                .locateDevice({ deviceId: DeviceId.make("Medium_Phone") })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: expect.arrayContaining([
                expect.objectContaining({
                  id: macMini.id,
                  detail: "Device listing was incomplete.",
                }),
              ]),
            });
          }),
      ),
  );

  it.effect(
    "does not open a retained emulator by AVD name after an incomplete Android listing, while exact id still works",
    () => {
      let incomplete = false;
      return withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              Effect.suspend((): DeviceHost.DeviceOperations["list"] =>
                incomplete
                  ? Effect.succeed({
                      devices: [],
                      detail: "adb devices timed out",
                      incompletePlatforms: ["android"] as const,
                    })
                  : defaultList,
              ),
          }),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            incomplete = true;
            expect(
              yield* service
                .open({
                  threadId,
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: DeviceId.make("Medium_Phone"),
                  platform: "android",
                })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceOperationError",
              operation: "list",
              reason: "request_failed",
              cause: {
                _tag: "DeviceListFailedError",
                deviceId: "Medium_Phone",
                hosts: [{ id: LOCAL_DEVICE_HOST_ID, detail: "adb devices timed out" }],
              },
            });
            expect(
              yield* service.open({
                threadId,
                hostId: LOCAL_DEVICE_HOST_ID,
                deviceId: DeviceId.make("emulator-5554"),
                platform: "android",
              }),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, deviceId: "emulator-5554" });
          }),
      );
    },
  );

  it.effect("finds an open device by id on whichever host it is on", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        yield* open(service, "mac-mini", "MAC-UDID");
        const deviceId = DeviceId.make("MAC-UDID");
        expect(
          Option.getOrUndefined(yield* service.locateSession({ threadId, deviceId })),
        ).toMatchObject({ threadId, hostId: "mac-mini", deviceId });
        const error = yield* service
          .locateSession({ threadId, deviceId, hostId: LOCAL_DEVICE_HOST_ID })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "DeviceOnOtherHostError",
          host: thisMachine,
          hosts: [macMini],
        });
      }),
    ),
  );
});

describe("Android boot and stream readiness", () => {
  const avd = {
    id: "Medium_Phone_API_37.0",
    name: "Medium_Phone_API_37.0",
    version: "Android",
    platform: "android" as const,
    booted: false,
    physical: false,
  };
  const makeOps = (http: HttpClient.HttpClient, run: DeviceHost.DeviceHostReady["run"]) =>
    makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http,
      run,
      platformAvailable: () => Effect.succeed(true),
    });

  it.effect("waits for sys.boot_completed=1 beyond the hub boot window and warms serve-emu", () =>
    Effect.gen(function* () {
      let bootCompletedPolls = 0;
      let healthCalls = 0;
      let warmed = false;
      const bootStarted = yield* Deferred.make<void>();
      const bootPollReady = yield* Deferred.make<void>();
      const healthStarted = yield* Deferred.make<void>();

      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname === "/api/devices/boot") {
              yield* Deferred.succeed(bootStarted, undefined);
              // 178 s boot + 3 s getprop polling crosses 180 s, proving post-boot gets its own budget.
              yield* Effect.sleep(Duration.seconds(178));
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            if (url.pathname === "/vendor/serve-emu/health") {
              expect(url.searchParams.get("device")).toBe("emulator-5554");
              healthCalls++;
              if (healthCalls === 1) {
                yield* Deferred.succeed(healthStarted, undefined);
                // Cold serve-emu init can outlast the client's 15 s first-frame timer.
                yield* Effect.sleep(Duration.seconds(20));
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ok: false, error: "transient scrcpy error" }, { status: 503 }),
                );
              }
              warmed = true;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, status: "streaming" }),
              );
            }
            throw new Error(`Unexpected hub request: ${request.url}`);
          }),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              bootCompletedPolls++;
              if (bootCompletedPolls === 1) yield* Deferred.succeed(bootPollReady, undefined);
              return { code: 0, stdout: bootCompletedPolls >= 3 ? "1\r\n" : "\n", stderr: "" };
            }
            return {
              code: 0,
              stdout: "List of devices attached\nemulator-5554\tdevice\n",
              stderr: "",
            };
          }),
      );

      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(bootStarted);
      yield* TestClock.adjust(Duration.seconds(178));
      yield* Deferred.await(bootPollReady);
      expect(healthCalls).toBe(0);

      yield* TestClock.adjust(Duration.millis(1_500));
      expect(healthCalls).toBe(0);
      yield* TestClock.adjust(Duration.millis(1_500));
      yield* Deferred.await(healthStarted);

      yield* TestClock.adjust(Duration.seconds(20));
      yield* TestClock.adjust(Duration.seconds(2));

      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(warmed).toBe(true);
    }),
  );

  it.effect("stops a failed boot's emulator only once adb lists it", () =>
    Effect.gen(function* () {
      let registered = false;
      const shutdowns: string[] = [];
      const firstListing = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          // oxlint-disable-next-line eslint/require-yield -- a fake HTTP handler: the generator turns its thrown "Missing shutdown body" into a defect and needs no effect to yield
          Effect.gen(function* () {
            if (new URL(request.url).pathname === "/api/devices/shutdown") {
              if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
              shutdowns.push(new TextDecoder().decode(request.body.body));
              return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                id: "emulator-5554",
                serial: "emulator-5554",
                error: `Failed while waiting for ${avd.id} to come online`,
              }),
            );
          }),
        ),
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(firstListing, undefined);
            return {
              code: 0,
              stdout: `List of devices attached\n${registered ? "emulator-5554\toffline\n" : ""}`,
              stderr: "",
            };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstListing);
      yield* TestClock.adjust(Duration.millis(1_500));
      expect(shutdowns).toEqual([]);

      registered = true;
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error._tag).toBe("DeviceBootError");
      expect(shutdowns.map((body) => decodeJson(body))).toEqual([
        { platform: "android", id: "emulator-5554" },
      ]);
    }),
  );

  it.effect("stops the emulator when the hub's own 180 s adb wait times out", () =>
    Effect.gen(function* () {
      const shutdowns: string[] = [];
      const bootStarted = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (new URL(request.url).pathname === "/api/devices/shutdown") {
              if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
              shutdowns.push(new TextDecoder().decode(request.body.body));
              return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
            }
            yield* Deferred.succeed(bootStarted, undefined);
            // expo-device-hub 0.26.1 spawns the emulator, then waits 180 s for adb to come online.
            yield* Effect.sleep(Duration.seconds(185));
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                id: "emulator-5554",
                serial: "emulator-5554",
                error: "Timed out waiting for the emulator to come online",
              }),
            );
          }),
        ),
        () =>
          Effect.succeed({
            code: 0,
            stdout: "List of devices attached\nemulator-5554\tunauthorized\n",
            stderr: "",
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(bootStarted);
      yield* TestClock.adjust(Duration.seconds(185));
      yield* TestClock.adjust(Duration.seconds(5));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error._tag).toBe("DeviceBootError");
      expect(shutdowns.map((body) => decodeJson(body))).toEqual([
        { platform: "android", id: "emulator-5554" },
      ]);
    }),
  );

  it.effect("fails with launch_failed after a confirmed emulator exit", () =>
    Effect.gen(function* () {
      const firstOmission = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: true, serial: "emulator-5554" }),
            ),
          ),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              return { code: 1, stdout: "", stderr: "adb: device 'emulator-5554' not found" };
            }
            yield* Deferred.succeed(firstOmission, undefined);
            return { code: 0, stdout: "List of devices attached\n", stderr: "" };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstOmission);
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error).toMatchObject({
        _tag: "DeviceBootError",
        deviceId: avd.id,
        reason: "launch_failed",
      });
    }),
  );
});
