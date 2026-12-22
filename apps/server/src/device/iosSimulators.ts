import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DeviceHostReady } from "./DeviceHost.ts";

const decodeInventory = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      devices: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
    }),
  ),
);
const decodeDevice = Schema.decodeUnknownOption(
  Schema.Struct({
    udid: Schema.String.check(Schema.isUUID()),
    name: Schema.NonEmptyString,
    state: Schema.String,
    isAvailable: Schema.Boolean,
    deviceTypeIdentifier: Schema.optional(Schema.String),
    dataPath: Schema.optional(Schema.String),
    lastBootedAt: Schema.optional(Schema.NullOr(Schema.String)),
    lastUsedAt: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);

// expo-device-hub 0.26.1 omits available simulators with no usage timestamps.
export const listIosSimulators = Effect.fn("DeviceHost.listIosSimulators")(function* (
  run: DeviceHostReady["run"],
  // SSH banners reach stderr on success. Ownership checks are local, so they can refuse any warning.
  refuseWarnings = false,
) {
  const result = yield* run("xcrun", ["simctl", "list", "devices", "available", "--json"], {
    timeoutMs: 10_000,
  });
  if (result.code !== 0 || (refuseWarnings && result.stderr.trim())) return undefined;
  const inventory = decodeInventory(result.stdout);
  if (Option.isNone(inventory)) return undefined;
  const ids = new Set<string>();
  const devices = [];
  for (const [runtime, entries] of Object.entries(inventory.value.devices)) {
    const version = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+(?:-\d+)*)$/.exec(runtime);
    if (!version) continue;
    for (const entry of entries) {
      const device = Option.getOrUndefined(decodeDevice(entry));
      if (!device || !device.name.trim() || ids.has(device.udid.toLowerCase())) return undefined;
      ids.add(device.udid.toLowerCase());
      if (device.isAvailable)
        // Xcode 27.3 reports the boot time as lastUsedAt, which ordinary use does not change.
        devices.push({
          ...device,
          bootedAt: device.lastBootedAt ?? device.lastUsedAt,
          runtime,
          version: `iOS ${version[1]!.replaceAll("-", ".")}`,
        });
    }
  }
  return devices;
});
