import type { ManagedPolicySummary } from "@t3tools/contracts";
import { isCiEnvironment, isDoNotTrackSet } from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

const ENVIRONMENT_FALSE = new Set(["false", "0", "no", "off"]);
const ENVIRONMENT_TRUE = new Set(["true", "1", "yes", "on"]);

/** What keeps usage data off over the setting, in the order the server checks it. */
export function blockedBy(
  environment: Readonly<Record<string, string | undefined>>,
  policy: ManagedPolicySummary | undefined,
): "policy" | "environment" | undefined {
  if (policy?.limits?.telemetry === false) return "policy";
  const preference = environment.T3CODE_TELEMETRY_ENABLED?.trim().toLowerCase() ?? "";
  const enabled = ENVIRONMENT_TRUE.has(preference)
    ? true
    : ENVIRONMENT_FALSE.has(preference)
      ? false
      : !isCiEnvironment(environment);
  return enabled && !isDoNotTrackSet(environment) ? undefined : "environment";
}

export interface TelemetryConsent {
  /** The `telemetryEnabled` setting; `undefined` until settings load. */
  readonly current: boolean | undefined;
}

/**
 * Follows the user's `telemetryEnabled` setting for checks that cannot wait on settings, such as a
 * span exporter. Without a settings service (the headless `connect` CLI) nothing was opted out here.
 *
 * `DO_NOT_TRACK` is saved as an opt-out, so unsetting the variable later does not quietly turn
 * usage data back on. Desktop learns it from the login shell after startup, so it is re-checked.
 */
export const follow = Effect.fn("TelemetryConsent.follow")(function* (
  environment: Readonly<Record<string, string | undefined>>,
) {
  const service = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(service)) {
    return {
      consent: { current: true } as TelemetryConsent,
      persistEnvironmentOptOut: Effect.void,
    };
  }
  const settings = service.value;
  const consent: { current: boolean | undefined } = { current: undefined };
  const persistEnvironmentOptOut = Effect.suspend(() =>
    consent.current === true && isDoNotTrackSet(environment)
      ? settings.updateSettings({ telemetryEnabled: false }).pipe(
          Effect.tap((next) => Effect.sync(() => (consent.current = next.telemetryEnabled))),
          Effect.asVoid,
          Effect.catch((cause) =>
            Effect.logWarning("Could not save the DO_NOT_TRACK opt-out", { cause }),
          ),
        )
      : Effect.void,
  );
  const changes = yield* settings.subscribeChanges;
  yield* settings.getSettings.pipe(
    Effect.tap((loaded) => Effect.sync(() => (consent.current = loaded.telemetryEnabled))),
    Effect.andThen(persistEnvironmentOptOut),
    Effect.andThen(
      Stream.runForEach(changes, (next) =>
        Effect.sync(() => (consent.current = next.telemetryEnabled)),
      ),
    ),
    // Unreadable settings leave consent unknown, which sends nothing.
    Effect.catch((cause) => Effect.logWarning("Could not read the usage data setting", { cause })),
    Effect.forkScoped,
  );
  return { consent: consent as TelemetryConsent, persistEnvironmentOptOut };
});
