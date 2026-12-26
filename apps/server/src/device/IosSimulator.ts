import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DeviceHostReady } from "./DeviceHost.ts";
import {
  DeviceOperationError,
  type DeviceError,
  type IosSimulatorInput,
  type IosSimulatorCatalog,
} from "@t3tools/contracts/device";

const decodeInventory = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      runtimes: Schema.Array(
        Schema.Struct({
          identifier: Schema.String,
          name: Schema.String,
          isAvailable: Schema.Boolean,
          supportedDeviceTypes: Schema.optional(
            Schema.Array(Schema.Struct({ identifier: Schema.String, name: Schema.String })),
          ),
        }),
      ),
      devices: Schema.Record(
        Schema.String,
        Schema.Array(
          Schema.Struct({
            udid: Schema.String,
            state: Schema.String,
            name: Schema.optional(Schema.String),
            isAvailable: Schema.Boolean,
          }),
        ),
      ),
    }),
  ),
);

export type IosInventory = Effect.Success<ReturnType<typeof decodeInventory>>;

export const runIosSimulator = Effect.fn("IosSimulator.run")(function* (
  run: DeviceHostReady["run"],
  input: IosSimulatorInput,
  reservations?: (
    inventory: IosInventory,
    catalog: IosSimulatorCatalog,
    forget: string | undefined,
  ) => Effect.Effect<IosSimulatorCatalog, DeviceError>,
) {
  const operation = "iOS simulator " + input.type;
  // Retention only changes local ownership records. It is never a host command.
  if (input.type === "retain" || (input.type === "forgetReservation" && !reservations))
    return yield* new DeviceOperationError({
      operation,
      reason: "invalid_payload",
      cause: "Local registry operation",
    });
  const command = (...args: string[]) =>
    run("xcrun", ["simctl", ...args], { timeoutMs: 60000, maxOutputBytes: 8388608 }).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(result.stdout)
          : Effect.fail(
              new DeviceOperationError({
                operation,
                reason: "command_failed",
                exitCode: result.code,
                cause: result.stderr,
              }),
            ),
      ),
    );
  const inventory = yield* decodeInventory(yield* command("list", "--json")).pipe(
    Effect.mapError(
      (cause) => new DeviceOperationError({ operation, reason: "invalid_payload", cause }),
    ),
  );
  const catalog: IosSimulatorCatalog = inventory.runtimes
    .filter(
      (r) => r.isAvailable && r.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"),
    )
    .map((r) => ({
      id: r.identifier,
      name: r.name,
      models: (r.supportedDeviceTypes ?? [])
        .filter((m) => /^(iPhone|iPad)/.test(m.name))
        .map((m) => ({ id: m.identifier, name: m.name })),
    }))
    .filter((r) => r.models.length > 0)
    .sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
  if (input.type === "catalog" || input.type === "forgetReservation")
    return reservations
      ? yield* reservations(
          inventory,
          catalog,
          input.type === "catalog" ? undefined : input.reservation,
        )
      : catalog;
  if (input.type === "create") {
    if (!catalog.some((r) => r.id === input.runtime && r.models.some((m) => m.id === input.model)))
      return yield* new DeviceOperationError({
        operation,
        reason: "invalid_payload",
        cause: "Unavailable runtime or device type",
      });
    yield* command("create", input.name, input.model, input.runtime);
  } else {
    const stopped = Object.entries(inventory.devices).some(
      ([runtime, devices]) =>
        runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") &&
        devices.some((d) => d.udid === input.deviceId && d.isAvailable && d.state === "Shutdown"),
    );
    if (!stopped)
      return yield* new DeviceOperationError({
        operation,
        reason: "hub_rejected",
        cause: "Select a stopped iOS simulator.",
      });
    yield* command(input.type, input.deviceId, ...(input.type === "rename" ? [input.name] : []));
  }
  return [];
});
