import {
  DeviceBootError,
  DeviceOperationError,
  type DeviceHostId,
  type DevicePlatform,
  LOCAL_DEVICE_HOST_ID,
} from "@t3tools/contracts/device";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { DeviceHostReady, DeviceOperations, HostDevice } from "./DeviceHost.ts";
import { listIosSimulators } from "./iosSimulators.ts";

import { extractPng } from "@t3tools/shared/png";

const ATTACH_TIMEOUT = Duration.seconds(45);
const BOOT_TIMEOUT = Duration.minutes(3);
// expo-device-hub 0.26.1 spawns the emulator before its own 180 s adb wait; outlast it so its
// failure response, which carries the serial needed to stop that emulator, arrives.
const HUB_BOOT_REQUEST_TIMEOUT = Duration.minutes(4);
// expo-device-hub 0.26.1 waits 120 s on `xcrun simctl boot`; outlast it briefly so its error
// arrives first, while staying inside the 3-minute MCP client timeout.
const IOS_HUB_BOOT_REQUEST_TIMEOUT = Duration.seconds(130);
const ANDROID_BOOT_COMPLETED_TIMEOUT = Duration.minutes(2);
// Poll every 1.5 s once adb is online so boot completion is noticed quickly without hammering SSH hosts.
const ANDROID_BOOT_POLL_INTERVAL = Duration.millis(1_500);
// Cold serve-emu startup (ffmpeg probe + scrcpy-server + capture start) can outlast the client's 15 s frame timer.
const ANDROID_BOOT_WARMUP_TIMEOUT = Duration.seconds(60);
const ANDROID_STREAM_POLL_INTERVAL = Duration.seconds(2);
const ANDROID_MAX_WARMUP_FAILURES = 2;
const ANDROID_EXIT_PROBE_TIMEOUT = Duration.seconds(2);
// Reserve two exit-confirmation probes plus their gap inside each deadline so exit checks never overshoot it.
const ANDROID_EXIT_CONFIRM_RESERVE_MS =
  Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT) * 2 + Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL);
// expo-device-hub 0.26.1 serve-emu middleware.js returns 503 with this message during its 5 s SPAWN_RETRY_COOLDOWN_MS.
const SERVE_EMU_COOLING_DOWN = /cooling down after a failure/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const SCREENSHOT_TIMEOUT = Duration.seconds(20);
// The hub's Android shutdown waits up to 30 s for the emulator to leave adb after the kill.
const ANDROID_SHUTDOWN_TIMEOUT = Duration.seconds(45);
const ADB_DEVICES_TIMEOUT = Duration.seconds(10);
// How long a freshly spawned emulator gets to show up in `adb devices` before a stop is attempted.
const ANDROID_SPAWN_REGISTER_TIMEOUT = Duration.seconds(30);
// Let the hub's 30 s simctl timeout report its cause first.
const LIST_TIMEOUT_SECONDS = 40;
// expo-device-hub 0.19.1 reports a failed simulator listing only as text; its error ids are hashes.
const SIMULATOR_LIST_FAILED =
  /^\[apple-utils\] (?:Failed to (?:run `xcrun simctl list devices|parse JSON output:|list devices:)|`xcrun simctl list devices --json` did not respond within )/;
// expo-device-hub 0.22.1 returns no Android devices when avdmanager fails, before it runs adb.
const AVDMANAGER_LIST_FAILED = "[android-utils] Failed to run `avdmanager list avd`";
// expo-device-hub 0.26.1 starts its boot error with this when the emulator process already ended.
const HUB_EMULATOR_PROCESS_ENDED = "The emulator process for ";
const GETPROP_LINE = /^\[([^\]]+)\]: \[(.*)\]$/;
// Older runtimes reject the numeric display IDs passed by serve-sim.
const runsOnXcode26Runtime = (version: string) => Number(/^iOS (\d+)/.exec(version)?.[1]) <= 26;
const isSimulatorUdid = Schema.is(Schema.String.check(Schema.isUUID()));
// Allow serve-sim two 5s capture attempts plus overhead, reserving 8s for direct capture.
const SIMULATOR_CAPTURE_MS = 8_000;
const DEFAULT_DISPLAY_SCREENSHOT = `f=$(mktemp -t t3-screenshot) || exit 1
trap 'rm -f "$f"' 0
xcrun simctl io "$1" screenshot --type=png "$f" >/dev/null && base64 -i "$f"`;
const PHYSICAL_IOS_SCREENSHOT = `d=$(mktemp -d -t t3-screenshot) || exit 1
trap 'rm -f "$d/screen.png"; rmdir "$d"' 0
xcrun devicectl device capture screenshot --device "$1" --destination "$d/screen.png" --quiet --timeout 15 && base64 -i "$d/screen.png"`;

const CoreDeviceList = Schema.fromJsonString(
  Schema.Struct({ result: Schema.Struct({ devices: Schema.Array(Schema.Unknown) }) }),
);
const decodeCoreDeviceList = Schema.decodeUnknownOption(CoreDeviceList);
const decodePhysicalIosDevice = Schema.decodeUnknownOption(
  Schema.Struct({
    hardwareProperties: Schema.Struct({
      platform: Schema.Literal("iOS"),
      reality: Schema.Literal("physical"),
      udid: Schema.NonEmptyString,
    }),
    deviceProperties: Schema.Struct({
      name: Schema.NonEmptyString,
      osVersionNumber: Schema.String,
    }),
    connectionProperties: Schema.Struct({
      pairingState: Schema.Literal("paired"),
      tunnelState: Schema.Literals(["connected", "disconnected"]),
      transportType: Schema.optional(Schema.String),
    }),
  }),
);

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.Array(HubDevice),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  serial: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const ServeEmuHealth = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

// Hub diagnostics can carry a whole stderr dump.
const boundDiagnostics = (text: string) =>
  text.length > 2_000 ? `${text.slice(0, 1_999).replace(/[\uD800-\uDBFF]$/u, "")}…` : text;

// The hub's `error` is a util.inspect of Node's exec error; the stack and the
// inspected fields follow the first frame, so keep the lines before it.
const errorHead = (error: string) => {
  const lines = error.split(/\r?\n/);
  const firstFrame = lines.findIndex((line) => /^\s+at /.test(line));
  return (firstFrame === -1 ? lines : lines.slice(0, firstFrame))
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
};

const vendorPrefix = (platform: DevicePlatform) =>
  platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";

/** Device operations for a host that runs expo-device-hub at `origin`. */
export const makeDeviceHubOperations = (options: {
  readonly hostId: DeviceHostId;
  readonly origin: string;
  readonly localHubPid?: number;
  readonly token?: string | undefined;
  readonly http: HttpClient.HttpClient;
  readonly run: DeviceHostReady["run"];
  readonly platformAvailable: (platform: DevicePlatform) => Effect.Effect<boolean>;
  readonly iosHardwareAvailable?: Effect.Effect<boolean>;
  /** Gates listing AVDs, which the hub does not report until they boot. Phones need only adb. */
  readonly avdsAvailable?: Effect.Effect<boolean>;
}): DeviceOperations => {
  const { hostId, origin, run } = options;
  const { token } = options;
  const httpClient = (
    token === undefined
      ? options.http
      : options.http.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)))
  ).pipe(HttpClient.withScope);

  const fetchJson = Effect.fn("DeviceHubOperations.fetchJson")(function* <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
  ) {
    return yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.scoped,
      );
  });

  const hubJson = <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
    operation: string,
    timeout: Duration.Input = Duration.seconds(15),
  ) =>
    fetchJson(request, schema).pipe(
      Effect.timeout(timeout),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "request_failed", cause }),
      ),
    );

  const postJson = (path: string, body: Record<string, string>, operation: string) =>
    HttpClientRequest.post(`${origin}${path}`).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "invalid_payload", cause }),
      ),
    );

  // serve-sim publishes this registration after bootstatus and helper setup. A timed-out
  // grid start can still finish, and other hub processes can publish the same UDID.
  const hasLocalStream = (udid: string) =>
    options.localHubPid === undefined
      ? Effect.succeed(false)
      : fetchJson(
          HttpClientRequest.get(
            `${origin}${vendorPrefix("ios")}/api?device=${encodeURIComponent(udid)}`,
          ),
          Schema.NullOr(Schema.Struct({ device: Schema.String, pid: Schema.Int })),
        ).pipe(
          Effect.map((helper) => helper?.pid === options.localHubPid && helper?.device === udid),
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => false),
        );

  const attachIosStream = Effect.fn("DeviceHubOperations.attachIosStream")(function* (
    udid: string,
    operation: "open" | "boot",
  ) {
    if (operation === "open" && (yield* hasLocalStream(udid))) return;
    const request = yield* postJson(`${vendorPrefix("ios")}/grid/api/start`, { udid }, operation);
    const timeout =
      operation === "open" && options.localHubPid !== undefined ? ATTACH_TIMEOUT : BOOT_TIMEOUT;
    const result = yield* fetchJson(request, HubActionResult).pipe(
      Effect.timeout(timeout),
      Effect.result,
    );
    if (result._tag === "Success" && result.success.ok) return;
    const cause = result._tag === "Failure" ? result.failure : result.success;
    const timedOut = Cause.isTimeoutError(cause);
    const httpStatus =
      HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
        ? cause.reason.response.status
        : undefined;
    if (timedOut && (yield* hasLocalStream(udid))) return;
    return yield* new DeviceOperationError({
      operation: "attach stream",
      reason:
        httpStatus !== undefined || result._tag === "Success" ? "hub_rejected" : "request_failed",
      ...(timedOut ? { timeoutMs: Duration.toMillis(timeout) } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      cause,
    });
  });

  // Mirrors the hub's own adb discovery for when it skips it.
  const listAdbDevices = Effect.gen(function* () {
    const listed = yield* run("adb", ["devices", "-l"]);
    if (listed.code !== 0) return undefined;
    const serials = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .flatMap(([serial, state]) => (serial && state === "device" ? [serial] : []));
    return yield* Effect.forEach(serials, (serial) =>
      Effect.gen(function* () {
        const getprop = yield* run("adb", ["-s", serial, "shell", "getprop"]);
        const props = new Map(
          getprop.stdout.split(/\r?\n/).flatMap((line) => {
            const match = GETPROP_LINE.exec(line.trim());
            return match ? [[match[1]!, match[2]!] as const] : [];
          }),
        );
        const emulator = props.get("ro.kernel.qemu") === "1" || props.get("ro.boot.qemu") === "1";
        const avdName = emulator
          ? (yield* run("adb", ["-s", serial, "emu", "avd", "name"])).stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line && line !== "OK" && !line.startsWith("KO"))
          : undefined;
        const model = props.get("ro.product.model");
        const manufacturer = props.get("ro.product.manufacturer");
        const release = props.get("ro.build.version.release");
        return {
          id: serial,
          name: emulator
            ? (avdName ?? serial)
            : model
              ? [manufacturer, model].filter(Boolean).join(" ")
              : serial,
          platform: "android",
          version: release
            ? `Android ${/^\d+$/.test(release) ? `${release}.0` : release}`
            : "Android",
          booted: true,
          physical: !emulator,
        } satisfies HostDevice;
      }),
    );
  });

  const list: DeviceOperations["list"] = Effect.gen(function* () {
    const hub = fetchJson(HttpClientRequest.get(`${origin}/api/devices`), HubDeviceList).pipe(
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation: "list", reason: "request_failed", cause }),
      ),
      Effect.timeoutOption(Duration.seconds(LIST_TIMEOUT_SECONDS)),
    );
    const iosAvailable = yield* options.iosHardwareAvailable ?? options.platformAvailable("ios");
    const [listed, simulators] = yield* Effect.all(
      [hub, iosAvailable ? listIosSimulators(run) : Effect.undefined],
      { concurrency: 2 },
    );
    if (Option.isNone(listed)) {
      return {
        devices: [],
        detail: `The device hub did not answer within ${LIST_TIMEOUT_SECONDS} seconds.`,
        incompletePlatforms: yield* Effect.filter(["ios", "android"] as const, (platform) =>
          options.platformAvailable(platform),
        ),
      };
    }
    const hubList = listed.value;
    const devices: Array<HostDevice> = [...hubList.simulators, ...hubList.emulators];
    if (iosAvailable) {
      const inventory = yield* run(
        "xcrun",
        [
          "devicectl",
          "list",
          "devices",
          "--quiet",
          "--timeout",
          "5",
          "--json-output",
          "/dev/stdout",
        ],
        { timeoutMs: 8_000 },
      );
      const decoded = inventory.code === 0 ? decodeCoreDeviceList(inventory.stdout) : Option.none();
      if (Option.isSome(decoded)) {
        const phones: HostDevice[] = [];
        for (const entry of decoded.value.result.devices) {
          const phone = decodePhysicalIosDevice(entry);
          if (Option.isNone(phone)) continue;
          const { hardwareProperties, deviceProperties, connectionProperties } = phone.value;
          // An available Wi-Fi device can have an idle tunnel until the first live request.
          if (
            connectionProperties.tunnelState === "disconnected" &&
            connectionProperties.transportType !== "localNetwork"
          )
            continue;
          if (
            devices.some(
              (device) => device.id === hardwareProperties.udid && device.platform === "ios",
            )
          )
            continue;
          phones.push({
            id: hardwareProperties.udid,
            name: deviceProperties.name,
            version: `iOS ${deviceProperties.osVersionNumber}`,
            platform: "ios",
            booted: true,
            physical: true,
            previewMode: "screenshot",
          });
        }
        if (phones.length > 0) {
          const capture = yield* run(
            "xcrun",
            ["devicectl", "help", "device", "capture", "screenshot"],
            {
              timeoutMs: 5_000,
            },
          );
          // devicectl can return the parent command's help with a successful exit.
          if (
            capture.code === 0 &&
            /^USAGE: devicectl device capture screenshot\b/m.test(capture.stdout)
          ) {
            devices.push(...phones);
          }
        }
      }
    }
    const androidAvailable = yield* options.platformAvailable("android");
    const avdsAvailable =
      androidAvailable && (yield* options.avdsAvailable ?? Effect.succeed(true));
    const warnings = hubList.errors?.filter(
      (error) =>
        // The host summary already explains a missing Android SDK; the hub's failed probes are noise.
        !(!androidAvailable && error.message.startsWith("[android-utils] ")) &&
        // Without emulator tooling, avdmanager is expected to be missing.
        !(!avdsAvailable && error.message.startsWith(AVDMANAGER_LIST_FAILED)) &&
        // CoreSimulator can retain deleted devices; their optional usage timestamps are absent.
        !(
          error.message.startsWith("[apple-utils] Failed to read CoreSimulator plist at ") &&
          /\/CoreSimulator\/Devices\/[^/]+\/device\.plist:$/.test(error.message) &&
          /(?:^Error:\s*ENOENT:|\bcode:\s*['"]ENOENT['"])/.test(error.error ?? "")
        ),
    );
    const details =
      warnings?.map((error) => {
        const head = errorHead(error.error ?? "");
        return boundDiagnostics(head ? `${error.message} ${head}` : error.message);
      }) ?? [];
    let androidDiscoveryIncomplete = false;
    if (androidAvailable) {
      if (hubList.errors?.some((error) => error.message.startsWith(AVDMANAGER_LIST_FAILED))) {
        const adbDevices = yield* listAdbDevices;
        if (adbDevices === undefined) {
          androidDiscoveryIncomplete = true;
          details.push("Could not list Android devices (adb devices -l).");
        } else {
          devices.push(...adbDevices);
        }
      }
    }
    if (avdsAvailable) {
      const avds = yield* run("emulator", ["-list-avds"]);
      // Discovered devices stay listed; the AVDs that could not be listed are a warning.
      if (avds.code !== 0) {
        androidDiscoveryIncomplete = true;
        details.push(
          `Could not list Android virtual devices (emulator -list-avds, exit code ${avds.code}). Discovered devices remain available.`,
        );
      }
      for (const name of (avds.code === 0 ? avds.stdout : "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)) {
        if (!devices.some((device) => device.platform === "android" && device.name === name)) {
          devices.push({
            id: name,
            name,
            platform: "android",
            version: "Android",
            booted: false,
            physical: false,
          });
        }
      }
    }
    const simulatorsUnlisted =
      hubList.simulators.length === 0 &&
      (hubList.errors ?? []).some((error) => SIMULATOR_LIST_FAILED.test(error.message));
    const unavailable = simulatorsUnlisted && !simulators?.length;
    const partial = !unavailable && (simulatorsUnlisted || (iosAvailable && !simulators));
    if (iosAvailable && !simulators && !unavailable)
      details.push("Could not check for unused iOS simulators. The list may be incomplete.");
    const listedIds = new Set(devices.map((device) => device.id));
    const iosSimulatorDataPaths = new Map<string, string>();
    for (const device of simulators ?? []) {
      if (hostId === LOCAL_DEVICE_HOST_ID && device.dataPath)
        iosSimulatorDataPaths.set(device.udid, device.dataPath);
      if (listedIds.has(device.udid) || !["Booted", "Shutdown"].includes(device.state)) continue;
      devices.push({
        id: device.udid,
        name: device.name,
        platform: "ios",
        version: device.version,
        booted: device.state === "Booted",
        physical: false,
      });
    }
    return {
      devices,
      detail: details.join("\n") || undefined,
      androidDiscoveryIncomplete,
      ...(iosSimulatorDataPaths.size ? { iosSimulatorDataPaths } : {}),
      ...(partial ? { iosDiscoveryIncomplete: true } : {}),
      ...(unavailable ? { incompletePlatforms: ["ios"] as const } : {}),
    };
  }).pipe(Effect.withSpan("DeviceHubOperations.list"));

  // The hub rejects a shutdown once `adb emu kill` has no serial left, as on a retry after an
  // exit that outlasted the request. Like the hub, count an emulator as off once adb no longer
  // lists its serial in any state.
  const adbListsSerial = (serial: string, timeoutMs: number) =>
    run("adb", ["devices"], { timeoutMs }).pipe(
      Effect.map(({ code, stdout }) =>
        code === 0
          ? stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === serial)
          : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
  const emulatorExited = (serial: string, timeoutMs = Duration.toMillis(ADB_DEVICES_TIMEOUT)) =>
    EMULATOR_SERIAL.test(serial) && timeoutMs > 0
      ? adbListsSerial(serial, timeoutMs).pipe(Effect.map((listed) => listed === false))
      : Effect.succeed(false);

  // Right after a spawn adb has not registered the emulator yet, so `emu kill` fails and
  // emulatorExited would misread the missing serial as an exit.
  const waitForEmulatorListed = Effect.fn("DeviceHubOperations.waitForEmulatorListed")(function* (
    serial: string,
  ) {
    const deadlineMs =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_SPAWN_REGISTER_TIMEOUT);
    while (true) {
      if (yield* adbListsSerial(serial, Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT))) return true;
      if ((yield* Clock.currentTimeMillis) >= deadlineMs) return false;
      yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
    }
  });

  const emulatorExitedDuringBoot = (
    device: HostDevice,
    serial: string,
    stage: string,
    cause: unknown,
  ) =>
    new DeviceBootError({
      hostId,
      deviceId: device.id,
      reason: "launch_failed",
      diagnostics: boundDiagnostics(
        `The emulator process for "${device.name}" (${serial}) exited ${stage}.`,
      ),
      cause,
    });

  // Require two omissions separated by a poll interval so a brief adb transport blip is not misread
  // as a process exit (an external adb server restart can still briefly return empty lists).
  // Callers reserve ANDROID_EXIT_CONFIRM_RESERVE_MS inside deadlineMs so exit checks stay within budget.
  const confirmEmulatorExited = Effect.fn("DeviceHubOperations.confirmEmulatorExited")(function* (
    serial: string,
    deadlineMs: number,
  ) {
    const probeTimeoutMs = Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT);
    const firstBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
    if (!(yield* emulatorExited(serial, firstBudgetMs))) return false;
    if (
      deadlineMs - (yield* Clock.currentTimeMillis) <=
      Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL)
    ) {
      return false;
    }
    yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
    const secondBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
    return yield* emulatorExited(serial, secondBudgetMs);
  });

  // Returns true once sys.boot_completed=1, false if a slow boot outlasts the deadline (so boot
  // degrades to opening), and fails with DeviceBootError only when the emulator is confirmed gone.
  const waitForAndroidBootCompleted = Effect.fn("DeviceHubOperations.waitForAndroidBootCompleted")(
    function* (device: HostDevice, serial: string, deadlineMs: number) {
      const probeDeadlineMs = deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS;
      while (true) {
        const remainingMs = probeDeadlineMs - (yield* Clock.currentTimeMillis);
        if (remainingMs <= 0) {
          yield* Effect.logWarning("Timed out waiting for Android boot completion", {
            hostId,
            serial,
          });
          return false;
        }
        const probe = yield* run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
          timeoutMs: Math.min(Duration.toMillis(ADB_DEVICES_TIMEOUT), remainingMs),
        });
        if (probe.code === 0 && probe.stdout.trim() === "1") return true;
        if (probe.code !== 0 && (yield* confirmEmulatorExited(serial, deadlineMs))) {
          return yield* emulatorExitedDuringBoot(device, serial, "before finishing boot", probe);
        }
        if (
          probeDeadlineMs - (yield* Clock.currentTimeMillis) <=
          Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL)
        ) {
          yield* Effect.logWarning("Timed out waiting for Android boot completion", {
            hostId,
            serial,
          });
          return false;
        }
        yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
      }
    },
  );

  // serve-emu starts its capture session lazily on /health and returns 200 once streaming.
  // Video/HTTP failures degrade so agent-only flows and Reconnect still work; a confirmed
  // emulator exit fails so boot does not return a gone serial.
  const warmAndroidStream = Effect.fn("DeviceHubOperations.warmAndroidStream")(function* (
    device: HostDevice,
    serial: string,
    deadlineMs: number,
  ) {
    const probeDeadlineMs = deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS;
    let startupFailures = 0;
    while (true) {
      const remainingMs = probeDeadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) {
        yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
        return;
      }
      const attempt = yield* httpClient
        .execute(
          HttpClientRequest.get(
            `${origin}${vendorPrefix("android")}/health?device=${encodeURIComponent(serial)}`,
          ),
        )
        .pipe(
          Effect.flatMap((res) =>
            HttpClientResponse.schemaBodyJson(ServeEmuHealth)(res).pipe(
              Effect.option,
              Effect.map((body) => ({ status: res.status, body })),
            ),
          ),
          Effect.scoped,
          Effect.timeout(Duration.millis(remainingMs)),
          Effect.result,
        );
      if (attempt._tag === "Failure") {
        if (yield* confirmEmulatorExited(serial, deadlineMs)) {
          return yield* emulatorExitedDuringBoot(
            device,
            serial,
            "during stream warm-up",
            attempt.failure,
          );
        }
        yield* Effect.logWarning("Android stream warm-up request failed", {
          hostId,
          serial,
          reason: Cause.isTimeoutError(attempt.failure) ? "timeout" : "request_failed",
        });
        return;
      }
      const response = attempt.success;
      const body = Option.getOrUndefined(response.body);
      if (
        response.status >= 200 &&
        response.status < 300 &&
        body !== undefined &&
        body.ok &&
        (body.status === undefined || body.status === "streaming")
      ) {
        return;
      }
      if (response.status !== 503) {
        yield* Effect.logWarning("Android stream warm-up returned an unexpected response", {
          hostId,
          serial,
          status: response.status,
        });
        return;
      }
      if (yield* confirmEmulatorExited(serial, deadlineMs)) {
        return yield* emulatorExitedDuringBoot(
          device,
          serial,
          "during stream warm-up",
          body ?? { status: response.status },
        );
      }
      const coolingDown = SERVE_EMU_COOLING_DOWN.test(body?.error ?? "");
      if (!coolingDown && ++startupFailures >= ANDROID_MAX_WARMUP_FAILURES) {
        yield* Effect.logWarning("Android stream warm-up did not become ready", {
          hostId,
          serial,
          status: response.status,
        });
        return;
      }
      if (
        probeDeadlineMs - (yield* Clock.currentTimeMillis) <=
        Duration.toMillis(ANDROID_STREAM_POLL_INTERVAL)
      ) {
        yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
        return;
      }
      yield* Effect.sleep(ANDROID_STREAM_POLL_INTERVAL);
    }
  });

  const boot: DeviceOperations["boot"] = Effect.fn("DeviceHubOperations.boot")(
    function* (device, context) {
      const isIos = device.platform === "ios";
      const result = yield* postJson(
        "/api/devices/boot",
        { platform: device.platform, id: device.id, name: device.name },
        "boot",
      ).pipe(
        Effect.flatMap((request) =>
          hubJson(
            request,
            HubActionResult,
            "boot",
            isIos ? IOS_HUB_BOOT_REQUEST_TIMEOUT : HUB_BOOT_REQUEST_TIMEOUT,
          ),
        ),
        Effect.catchIf(
          (error) => isIos && error.operation === "boot" && Cause.isTimeoutError(error.cause),
          (error) =>
            Effect.fail(
              new DeviceBootError({
                hostId,
                deviceId: device.id,
                reason: "timeout",
                diagnostics: `The device hub did not respond within ${Duration.toSeconds(IOS_HUB_BOOT_REQUEST_TIMEOUT)} seconds while booting the iOS simulator. CoreSimulatorService may need restarting.`,
                cause: error.cause,
              }),
            ),
        ),
      );
      if (!result.ok) {
        // Keep the hub's launch command and nested failure available to agents for recovery.
        const diagnostics = [
          result.error,
          ...(result.errors ?? []).flatMap((error) => [error.message, error.error]),
        ]
          .filter((text) => text?.trim())
          .join("\n\n");
        // The hub reports the serial but leaves the emulator running when its wait for adb fails.
        if (
          device.platform === "android" &&
          !device.physical &&
          result.serial &&
          EMULATOR_SERIAL.test(result.serial) &&
          !result.error?.startsWith(HUB_EMULATOR_PROCESS_ENDED)
        ) {
          const serial = result.serial;
          yield* waitForEmulatorListed(serial).pipe(
            Effect.flatMap((listed) =>
              listed
                ? shutdown({ ...device, id: serial })
                : Effect.logWarning("The emulator a failed boot spawned never reached adb", {
                    hostId,
                    serial,
                  }),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("Failed to stop the emulator a failed boot left running", {
                hostId,
                serial,
                cause,
              }),
            ),
          );
        }
        return yield* new DeviceBootError({
          hostId,
          deviceId: device.id,
          reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(
            diagnostics,
          )
            ? "disk_space"
            : /timed? out|timeout|did not respond within/i.test(diagnostics)
              ? "timeout"
              : "launch_failed",
          ...(diagnostics ? { diagnostics: boundDiagnostics(diagnostics) } : {}),
          cause: result,
        });
      }
      const bootedId = result.serial ?? result.id ?? device.id;
      if (device.platform === "ios") {
        if (!context?.deferIosAttach) yield* attachIosStream(device.id, "boot");
      } else if (
        device.platform === "android" &&
        !device.physical &&
        EMULATOR_SERIAL.test(bootedId)
      ) {
        const bootDeadlineMs =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_BOOT_COMPLETED_TIMEOUT);
        const bootCompleted = yield* waitForAndroidBootCompleted(device, bootedId, bootDeadlineMs);
        if (bootCompleted) {
          const warmupDeadlineMs =
            (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_BOOT_WARMUP_TIMEOUT);
          yield* warmAndroidStream(device, bootedId, warmupDeadlineMs);
        }
      }
      return bootedId;
    },
  );

  const attach: DeviceOperations["attach"] = Effect.fn("DeviceHubOperations.attach")(
    function* (device) {
      if (device.platform !== "ios") return;
      if (!device.physical) {
        yield* attachIosStream(device.id, "open");
        return;
      }

      // Unlike info details, lockState needs a live device and cannot return cached details.
      const probe = yield* run(
        "xcrun",
        [
          "devicectl",
          "device",
          "info",
          "lockState",
          "--device",
          device.id,
          "--quiet",
          "--timeout",
          "10",
        ],
        { timeoutMs: 13_000 },
      );
      if (probe.code !== 0) {
        return yield* new DeviceOperationError({
          operation: "open",
          reason: "ios_unreachable",
          exitCode: probe.code,
          cause: probe.stderr.trim(),
        });
      }
    },
  );

  const shutdown: DeviceOperations["shutdown"] = Effect.fn("DeviceHubOperations.shutdown")(
    function* (device) {
      const postShutdown = (path: string, body: Record<string, string>, timeout?: Duration.Input) =>
        postJson(path, body, "shutdown").pipe(
          Effect.flatMap((request) => hubJson(request, HubActionResult, "shutdown", timeout)),
          Effect.flatMap((result) =>
            result.ok
              ? Effect.void
              : Effect.fail(
                  new DeviceOperationError({
                    operation: "shutdown",
                    reason: "hub_rejected",
                    cause: result,
                  }),
                ),
          ),
        );
      // serve-sim's shutdown closes its in-process capture session before it
      // runs `simctl shutdown`; the hub's generic shutdown can leave that
      // session cached across a reboot. serve-sim runs simctl bare, though, so
      // a simulator that is already off fails there.
      yield* device.platform === "ios"
        ? postShutdown(`${vendorPrefix("ios")}/grid/api/shutdown`, { udid: device.id }).pipe(
            Effect.catch((cause) =>
              device.requireConfirmation
                ? Effect.fail(cause)
                : list.pipe(
                    Effect.flatMap(({ devices }) =>
                      devices.find((candidate) => candidate.id === device.id)?.booted === false
                        ? Effect.logInfo("iOS simulator was already shut down", {
                            deviceId: device.id,
                          })
                        : Effect.fail(cause),
                    ),
                  ),
            ),
          )
        : postShutdown(
            "/api/devices/shutdown",
            { platform: device.platform, id: device.id },
            ANDROID_SHUTDOWN_TIMEOUT,
          ).pipe(
            Effect.catch((cause) =>
              emulatorExited(device.id).pipe(
                Effect.flatMap((exited) =>
                  exited
                    ? Effect.logInfo("Android emulator has exited", {
                        deviceId: device.id,
                      })
                    : Effect.fail(cause),
                ),
              ),
            ),
          );
    },
  );

  const captureIosScreenshot = Effect.fn("DeviceHubOperations.captureIosScreenshot")(function* (
    udid: string,
    script: string,
    timeoutMs = Duration.toMillis(SCREENSHOT_TIMEOUT),
  ) {
    const capture = yield* run("sh", ["-c", script, "sh", udid], {
      timeoutMs,
      maxOutputBytes: 64 * 1024 * 1024,
    });
    if (capture.code !== 0) {
      return yield* new DeviceOperationError({
        operation: "screenshot",
        reason: "command_failed",
        exitCode: capture.code,
        cause: capture.stderr.trim(),
      });
    }
    return new Uint8Array(Buffer.from(capture.stdout, "base64"));
  });

  const screenshot = Effect.fn("DeviceHubOperations.screenshot")(function* (device: HostDevice) {
    if (device.previewMode === "screenshot") {
      return yield* captureIosScreenshot(device.id, PHYSICAL_IOS_SCREENSHOT);
    }

    const localSimulator =
      hostId === LOCAL_DEVICE_HOST_ID &&
      device.platform === "ios" &&
      !device.physical &&
      device.booted &&
      isSimulatorUdid(device.id);
    const started = yield* Clock.currentTimeMillis;
    let status: number | undefined;
    const attempt = yield* httpClient
      .execute(
        HttpClientRequest.post(
          `${origin}${vendorPrefix(device.platform)}/api/screenshot?device=${encodeURIComponent(device.id)}`,
        ),
      )
      .pipe(
        Effect.flatMap((response) => {
          status = response.status;
          return HttpClientResponse.filterStatusOk(response);
        }),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.scoped,
        Effect.timeout(
          localSimulator
            ? Duration.millis(Duration.toMillis(SCREENSHOT_TIMEOUT) - SIMULATOR_CAPTURE_MS)
            : SCREENSHOT_TIMEOUT,
        ),
        Effect.result,
      );
    if (attempt._tag === "Success") return new Uint8Array(attempt.success);

    const responseStatus = status;
    const rejected =
      responseStatus !== undefined && (responseStatus < 200 || responseStatus >= 300);
    const original = new DeviceOperationError({
      operation: "screenshot",
      reason: rejected ? "hub_rejected" : "request_failed",
      cause: attempt.failure,
    });
    const elapsedMs = (yield* Clock.currentTimeMillis) - started;
    yield* Effect.logWarning("Device hub screenshot failed", {
      stage: rejected ? "http" : status === undefined ? "transport" : "body",
      status,
      timeout: Cause.isTimeoutError(attempt.failure),
      elapsedMs,
    });

    if (!localSimulator) {
      if (
        hostId !== LOCAL_DEVICE_HOST_ID &&
        device.platform === "ios" &&
        !device.physical &&
        runsOnXcode26Runtime(device.version) &&
        rejected
      ) {
        return yield* captureIosScreenshot(device.id, DEFAULT_DISPLAY_SCREENSHOT);
      }
      return yield* original;
    }
    if (rejected && responseStatus < 500) return yield* original;

    const budget = Math.min(
      SIMULATOR_CAPTURE_MS,
      Duration.toMillis(SCREENSHOT_TIMEOUT) - elapsedMs,
    );
    if (budget <= 0) return yield* original;
    const fallback = yield* captureIosScreenshot(
      device.id,
      DEFAULT_DISPLAY_SCREENSHOT,
      budget,
    ).pipe(Effect.timeout(Duration.millis(budget)), Effect.result);
    const png = fallback._tag === "Success" ? extractPng(fallback.success) : undefined;
    if (png) {
      yield* Effect.logInfo("Simulator screenshot recovered", {
        elapsedMs: (yield* Clock.currentTimeMillis) - started,
      });
      return png;
    }
    yield* Effect.logWarning("Simulator screenshot recovery failed", {
      stage: fallback._tag === "Success" ? "png" : "command",
      timeout:
        fallback._tag === "Failure" &&
        (Cause.isTimeoutError(fallback.failure) || fallback.failure.exitCode === 124),
      elapsedMs: (yield* Clock.currentTimeMillis) - started,
    });
    return yield* original;
  });

  // serve-sim's start boots a simulator that is off and waits for its boot to finish.
  return { list, boot, attach, shutdown, screenshot, fixedIdPlatforms: ["ios"] };
};
