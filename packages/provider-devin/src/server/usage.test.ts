import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { devinUsageReader } from "./usage.ts";
import { devinUserStatusToLimits } from "./usageLimits.ts";

it.effect("counts a request once, when it was made, however often Devin rewrites its history", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dataHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-" });
    const cli = path.join(dataHome, "devin", "cli");
    yield* fileSystem.makeDirectory(cli, { recursive: true });
    const message = (requestId: string, model: string) =>
      JSON.stringify({
        role: "assistant",
        metadata: {
          request_id: requestId,
          generation_model: model,
          metrics: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 100 },
        },
      });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT)`;
      yield* sql`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT, created_at INTEGER)`;
      yield* sql`INSERT INTO sessions VALUES ('s1', 'swe-1-7-high')`;
      const insert = (createdAt: number, chatMessage: string) =>
        sql`INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES ('s1', ${chatMessage}, ${createdAt})`;
      yield* insert(1_000, message("before", "swe-1-7-high"));
      yield* insert(5_000, message("inside", "gpt-5-6-luna-high-priority"));
      yield* insert(5_001, message("before", "swe-1-7-high"));
      yield* insert(5_002, message("inside", "gpt-5-6-luna-high-priority"));
      yield* insert(5_003, message("unnamed", ""));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: path.join(cli, "sessions.db") })));

    if (devinUsageReader.kind !== "scan") return assert.fail("expected a scan reader");
    const [source] = yield* devinUsageReader
      .scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("devin"),
            config: undefined,
            environment: { XDG_DATA_HOME: dataHome },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: 4_000_000,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      })
      .pipe(Effect.provideService(HostProcess.Platform, "linux"));
    assert.deepStrictEqual(
      source?.files?.[0]?.records.map((record) => [
        record.timestampMs,
        record.rateModel,
        record.speed,
        record.totals.uncachedInputTokens,
        record.totals.cachedInputTokens,
      ]),
      [
        [5_000_000, "gpt-5.6-luna", "fast", 10, 100],
        [5_003_000, "cognition/swe-1.7", "standard", 10, 100],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("shows a spent allowance, which Devin reports as a reset time without a percentage", () => {
  const limits = devinUserStatusToLimits(
    {
      userStatus: {
        planStatus: {
          planInfo: { billingStrategy: "BILLING_STRATEGY_QUOTA" },
          dailyQuotaResetAtUnix: "1797667200",
          weeklyQuotaRemainingPercent: 30,
          weeklyQuotaResetAtUnix: "1797753600",
        },
      },
    },
    "2026-12-18T00:00:00.000Z",
  );
  assert.deepStrictEqual(
    limits.windows.map((window) => [window.id, window.usedPercent]),
    [
      ["daily", 100],
      ["weekly", 70],
    ],
  );
});
