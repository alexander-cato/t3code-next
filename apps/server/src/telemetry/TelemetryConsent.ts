import { ServerSettings, TelemetryTier } from "@t3tools/contracts/settings";
import { ServerSetTelemetryTierInput, ServerTelemetryStatus } from "@t3tools/contracts/server";

type SavedChoice = Pick<ServerSettings, "telemetryTier" | "telemetryEnabled">;

/**
 * The level saved on this host. `telemetryEnabled` is the switch from before the levels: older
 * builds, a managed policy and `DO_NOT_TRACK` save `false` there, and that outranks a level.
 */
export const savedTier = (saved: SavedChoice): TelemetryTier =>
  saved.telemetryEnabled ? saved.telemetryTier : "off";

/**
 * Settings as a client reads them, with the level and the older switch in step. An opt-out held by
 * the switch alone loses its time, so it stays on this host instead of spreading as a choice.
 */
export function settingsForClient(settings: ServerSettings): ServerSettings {
  const telemetryTier = savedTier(settings);
  const { telemetryTierUpdatedAt, ...rest } = settings;
  return {
    ...rest,
    telemetryTier,
    telemetryEnabled: telemetryTier !== "off",
    ...(telemetryTierUpdatedAt !== undefined && telemetryTier === settings.telemetryTier
      ? { telemetryTierUpdatedAt }
      : {}),
  };
}

/** The level an older client asks for with its on/off switch, or undefined when nothing changes. */
export function tierFromSwitch(
  enabled: boolean,
  saved: TelemetryTier,
): ServerSetTelemetryTierInput | undefined {
  if (enabled === (saved !== "off")) return undefined;
  return enabled ? { tier: "minimal", raise: true } : { tier: "off" };
}

/** What holds telemetry off, for clients that know only the older switch. */
export function blockedBy(status: ServerTelemetryStatus): "policy" | "environment" | undefined {
  if (status.effectiveTier !== "off" || status.lockedBy === undefined) return undefined;
  return status.lockedBy === "managed_policy" ? "policy" : "environment";
}
