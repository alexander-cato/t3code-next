import type { UsageProviderKind } from "@t3tools/contracts/usage";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { ProviderUsageReader, ProviderUsageScan, UsageRecord } from "./usage.ts";

interface CachedRead {
  readonly stamp: string;
  readonly coveredSinceMs: number;
  readonly records: readonly UsageRecord[];
}

/** Reads usage an agent records in one SQLite database of its own, which it may be writing to. */
export function makeSqliteUsageReader<Config, R>(options: {
  readonly provider: UsageProviderKind;
  readonly rateModel: (model: string) => string;
  readonly databasePath: (environment: NodeJS.ProcessEnv) => Effect.Effect<string, never, R>;
  readonly read: (
    sql: SqlClient.SqlClient,
    sinceMs: number,
  ) => Effect.Effect<readonly UsageRecord[], SqlError.SqlError>;
  readonly unreadableMessage: string;
}): ProviderUsageReader<Config, FileSystem.FileSystem | Path.Path | R> {
  const cache = new Map<string, CachedRead>();

  const stampOf = Effect.fnUntraced(function* (file: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.stat(file).pipe(
      Effect.map((info) => {
        const mtimeMs = Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() });
        return `${info.size}:${mtimeMs}`;
      }),
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.succeed(error.reason._tag === "NotFound" ? null : "unreadable"),
      }),
    );
  });

  const scanDatabase = Effect.fn("sqliteUsageReader.scanDatabase")(function* (
    file: string,
    sinceMs: number,
    fromMemory: boolean,
  ) {
    const path = yield* Path.Path;
    const dir = path.dirname(file);
    const cached = cache.get(file);
    const covers = cached !== undefined && cached.coveredSinceMs <= sinceMs;
    const scanned = (records: readonly UsageRecord[]): ProviderUsageScan => ({
      dir,
      files: [{ path: file, records: records.filter((record) => record.timestampMs >= sinceMs) }],
    });
    if (fromMemory && covers) return { ...scanned(cached.records), refreshing: true as const };

    // Taken before the read, so a write that races it invalidates what was read.
    const main = yield* stampOf(file);
    if (main === null) {
      cache.delete(file);
      return { dir, files: null } satisfies ProviderUsageScan;
    }
    const stamp = `${main}/${yield* stampOf(`${file}-wal`)}`;
    if (covers && cached.stamp === stamp) return scanned(cached.records);

    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Fail promptly when the agent holds a lock instead of stalling the usage read.
      yield* sql.unsafe("PRAGMA busy_timeout = 100");
      return yield* options.read(sql, sinceMs);
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.provide(
        NodeSqliteClient.layer({ filename: file, readonly: true, readerWorker: true }),
      ),
      Effect.map((records) => {
        cache.set(file, { stamp, coveredSinceMs: sinceMs, records });
        return scanned(records);
      }),
      Effect.catchTags({
        SqlError: () =>
          Effect.succeed({
            ...scanned(cached?.records ?? []),
            status: "partial" as const,
            message: options.unreadableMessage,
          }),
      }),
    );
  });

  return {
    kind: "scan",
    provider: options.provider,
    rateModel: options.rateModel,
    scan: Effect.fn("sqliteUsageReader.scan")(function* ({ instances, windowStartMs, fromMemory }) {
      const files = yield* Effect.forEach(instances, ({ environment }) =>
        options.databasePath(environment),
      );
      return yield* Effect.forEach(new Set(files), (file) =>
        scanDatabase(file, windowStartMs, fromMemory === true),
      );
    }),
  };
}
