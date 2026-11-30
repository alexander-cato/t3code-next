import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Metric from "effect/Metric";
import * as TestClock from "effect/testing/TestClock";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";
import * as Metrics from "./Metrics.ts";

const ms = (value: number) => value * 1e6;

const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(5_950),
  delayP99Ns: ms(26),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(600_000),
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_980);
  });

  it.effect("publishes p99 and utilization and only counts stalls after startup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const samples = [stalled, stalled, { ...stalled, delayMaxNs: ms(26), activeMs: 10 }];
      const sample = Effect.sync(() => samples.shift());

      yield* Effect.gen(function* () {
        const monitor = yield* EventLoopMonitor.EventLoopMonitor;
        const previousStalls = yield* Metric.value(Metrics.serverEventLoopStallsTotal);
        assert.deepEqual(yield* monitor.health, {
          delayP99Ms: null,
          utilization: null,
          stallsTotal: 0,
        });
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(yield* monitor.health, {
          delayP99Ms: 6,
          utilization: stalled.utilization,
          stallsTotal: 0,
        });
        yield* monitor.latestNoticeableStall;
        assert.strictEqual((yield* monitor.health).stallsTotal, 1);
        assert.strictEqual((yield* Metric.value(Metrics.serverEventLoopDelayP99)).value, 6);
        const stalls = yield* Metric.value(Metrics.serverEventLoopStallsTotal);
        assert.strictEqual(stalls.count - previousStalls.count, 1);
        yield* monitor.latestNoticeableStall;
        assert.strictEqual((yield* monitor.health).stallsTotal, 1);
      }).pipe(
        Effect.provide(
          EventLoopMonitor.layerWith(Effect.succeed(sample), {
            filePath: `${dir}/stalls.ndjson`,
            maxBytes: 4096,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
