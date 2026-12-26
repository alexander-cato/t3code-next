// oxlint-disable effecttsgo/global-date -- Tests exercise the local calendar's DST boundary.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CALM_HOST_PRESSURE,
  severeHostPressureKinds,
  type HostPressure,
} from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  hideHostPressure,
  hostPressureDismissalClock,
  shownHostPressureKinds,
} from "./hostPressureDismissals.ts";

const studio = EnvironmentId.make("studio");
const HOUR = 60 * 60 * 1000;
const machine = (overrides: Partial<HostPressure>) => {
  const pressure = { ...CALM_HOST_PRESSURE, ...overrides };
  return { environmentId: studio, pressure, kinds: severeHostPressureKinds(pressure) };
};

describe("host pressure dismissals", () => {
  it("hides until the problem clears, then shows its return", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    expect(shownHostPressureKinds([], overloaded, 5_000)).toEqual(["cpu"]);
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + 48 * HOUR)).toEqual([]);

    const switched = machine({ io: "severe", severeSince: { io: 1_000 } });
    expect(shownHostPressureKinds(hidden, switched, 10_000)).toEqual([]);

    const returned = machine({ io: "severe", severeSince: { io: 90_000 } });
    expect(shownHostPressureKinds(hidden, returned, 100_000)).toEqual(["io"]);
  });

  it.each(["hour", "tomorrow"] as const)("honors a %s hide across overload episodes", (choice) => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const now = Date.parse("2026-06-01T13:08:37");
    const until = choice === "hour" ? now + HOUR : Date.parse("2026-06-02T09:00:00");
    vi.useFakeTimers({ now });
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    const hidden = hideHostPressure([], [overloaded], choice, now);
    const switched = machine({ io: "severe", severeSince: { io: 11_000 } });
    const clock = hostPressureDismissalClock(hidden);
    const wake = vi.fn();
    using _subscription = { [Symbol.dispose]: clock.subscribe(wake) };
    vi.advanceTimersByTime(until - now - 1);
    expect(shownHostPressureKinds(hidden, switched, clock.getSnapshot())).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(shownHostPressureKinds(hidden, switched, clock.getSnapshot())).toEqual(["io"]);
  });

  it("keeps Tomorrow on the next calendar day across Nuuk's spring DST gap", () => {
    vi.stubEnv("TZ", "America/Nuuk");
    try {
      const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
      const lateFriday = new Date(2026, 2, 27, 23, 30).getTime();
      const saturdayMorning = new Date(2026, 2, 28, 9).getTime();
      const hidden = hideHostPressure([], [overloaded], "tomorrow", lateFriday);
      expect(shownHostPressureKinds(hidden, overloaded, saturdayMorning - 1)).toEqual([]);
      expect(shownHostPressureKinds(hidden, overloaded, saturdayMorning)).toEqual(["cpu"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps showing a different problem on the same machine", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    const alsoFull = machine({
      cpu: "severe",
      disk: "severe",
      severeSince: { cpu: 1_000, disk: 6_000 },
    });
    expect(shownHostPressureKinds(hidden, alsoFull, 7_000)).toEqual(["disk"]);
  });
});
