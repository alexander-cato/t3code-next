// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as DatabaseBackup from "./DatabaseBackup.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = () =>
  NodeFS.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      return target.includes("/etilqs_") && target.endsWith(" (deleted)") ? [target] : [];
    } catch {
      return [];
    }
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-temp-"));
    const persistence = SqlitePersistence.layerFromPath(
      NodePath.join(tempDir, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
      for (let id = 0; id < 64; id++) {
        yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
      }
      const before = new Set(openDeletedTempFiles());
      const opened = yield* sql.withTransaction(
        Effect.gen(function* () {
          // A multi-row update can fail halfway, so SQLite journals every page
          // it changes, here well past the 64 KiB it holds in memory by default.
          yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
          return openDeletedTempFiles().filter((target) => !before.has(target));
        }),
      );
      assert.deepEqual(opened, []);
    }).pipe(
      Effect.provide(persistence),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("drops planner statistics a database already has", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-stats-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  const persistence = () =>
    SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(persistence()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);
      // A connection still using the old stats scans the table at each step.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence()));
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: dbPath,
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("names a database file that is not SQLite", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-notadb-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  NodeFS.writeFileSync(dbPath, "not a db\n");

  return Effect.gen(function* () {
    const opened = yield* Effect.void.pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.result,
    );

    assert.equal(opened._tag, "Failure");
    if (opened._tag === "Failure") {
      assert.isTrue(SqlError.isSqlError(opened.failure));
      assert.include(opened.failure.message, dbPath);
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(NodeServices.layer)("migration backups", (it) => {
  it.effect("keeps the original archive after a failed migration and restores the old ledger", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const dbPath = NodePath.join(directory, "statev2.sqlite");
      const backups = `${dbPath}.backups`;
      const raw = NodeSqliteClient.layer({ filename: dbPath });
      const boot = Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
      const readState = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [ledger] = yield* sql<{ readonly id: number }>`
          SELECT MAX(migration_id) AS id FROM effect_sql_migrations
        `;
        const [peer] = yield* sql<{ readonly last_error: string | null }>`
          SELECT last_error FROM peer_environment_links
        `;
        return [ledger?.id, peer?.last_error];
      }).pipe(Effect.provide(raw));

      yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 118 });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO peer_environment_links
          (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, last_error)
          VALUES ('peer', 'key', 'label', '[]', 'read', '2026-10-01', '2027-10-01', 'Transport: gone')
        `;
        yield* sql`CREATE TRIGGER fail_migration BEFORE UPDATE ON peer_environment_links
          BEGIN SELECT RAISE(ABORT, 'injected migration error'); END
        `;
      }).pipe(Effect.provide(raw));
      const launcherSnapshot = NodePath.join(directory, "pre-trial.sqlite");
      yield* fs.copyFile(dbPath, launcherSnapshot);

      assert.equal((yield* boot.pipe(Effect.result))._tag, "Failure");
      assert.deepEqual(yield* readState, [119, "Transport: gone"]);
      const [archive] = (yield* fs.readDirectory(backups)).filter((name) => name.endsWith(".gz"));
      assert.isDefined(archive);
      const archivePath = NodePath.join(backups, archive ?? "");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TRIGGER fail_migration`;
        yield* sql`UPDATE peer_environment_links SET last_error = 'changed after failure'`;
      }).pipe(Effect.provide(raw));
      assert.equal((yield* boot.pipe(Effect.result))._tag, "Failure");
      assert.deepEqual(yield* readState, [119, "Transport: gone"]);
      assert.deepEqual(
        (yield* fs.readDirectory(backups)).filter((name) => name.endsWith(".gz")),
        [archive],
      );

      const originalGzip = yield* fs.readFile(archivePath);
      yield* fs.writeFile(archivePath, originalGzip.subarray(0, -4));
      const corrupt = yield* boot.pipe(Effect.flip);
      assert.instanceOf(corrupt, DatabaseBackup.DatabaseRestoreError);
      assert.deepEqual(yield* readState, [119, "Transport: gone"]);
      yield* fs.writeFile(archivePath, originalGzip);

      // An older launcher restores SQLite's files and leaves the trial's pending metadata.
      yield* fs.writeFileString(
        NodePath.join(backups, "pending"),
        `${migrationManifest.at(-1)?.join("_")}\n${archive}\n`,
      );
      yield* fs.copyFile(launcherSnapshot, dbPath);
      assert.isTrue(yield* fs.exists(NodePath.join(backups, "pending")));
      assert.deepEqual(yield* readState, [118, "Transport: gone"]);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TRIGGER fail_migration`;
        yield* sql`UPDATE peer_environment_links SET last_error = 'written after rollback'`;
      }).pipe(Effect.provide(raw));
      yield* boot;
      assert.deepEqual(yield* readState, [migrationManifest.at(-1)?.[0], "written after rollback"]);
      assert.lengthOf(
        (yield* fs.readDirectory(backups)).filter((name) => name.endsWith(".gz")),
        2,
      );
      assert.isFalse(yield* fs.exists(NodePath.join(backups, "pending")));
    }),
  );

  it.effect("includes committed WAL pages, retains five archives, and refuses a damaged gzip", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const dbPath = NodePath.join(directory, "statev2.sqlite");
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
        (database) => Effect.sync(() => database.close()),
      );
      yield* Effect.sync(() =>
        writer.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE probe(value); INSERT INTO probe VALUES ('wal');",
        ),
      );
      let latest = "";
      for (let id = 1; id <= 6; id++) {
        latest = yield* DatabaseBackup.prepare(dbPath, `${id}`).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
        );
      }
      assert.lengthOf(
        (yield* fs.readDirectory(`${dbPath}.backups`)).filter((name) => name.endsWith(".gz")),
        5,
      );
      const restoredPath = NodePath.join(directory, "restored.sqlite");
      yield* DatabaseBackup.restore(restoredPath, latest);
      const readRestored = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`SELECT value FROM probe`,
      ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: restoredPath, readonly: true })));
      assert.deepEqual(yield* readRestored, [{ value: "wal" }]);
      const truncated = NodePath.join(directory, "truncated.gz");
      const gzip = yield* fs.readFile(latest);
      yield* fs.writeFile(truncated, gzip.subarray(0, -4));
      const failed = yield* DatabaseBackup.restore(restoredPath, truncated).pipe(Effect.flip);
      assert.equal(failed._tag, "DatabaseRestoreError");
      assert.deepEqual(yield* readRestored, [{ value: "wal" }]);
    }),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate when a pre-migration archive cannot be published", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const recorded = Math.max(...migrationManifest.map(([id]) => id)) - 1;
      yield* migrateTo(recorded);
      const backupDirectory = `${dbPath}.backups`;
      yield* fs.writeFileString(backupDirectory, "block archive creation");

      const open = Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
      const failure = yield* open.pipe(Effect.flip);
      assert.instanceOf(failure, DatabaseBackup.DatabaseBackupError);
      assert.equal(yield* latestRecordedMigrationId, recorded);

      yield* fs.remove(backupDirectory);
      yield* open;
      assert.equal(yield* latestRecordedMigrationId, recorded + 1);
      assert.lengthOf(yield* fs.readDirectory(backupDirectory), 1);
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = Math.max(...migrationManifest.map(([id]) => id)) - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
