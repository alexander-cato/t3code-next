// oxlint-disable effecttsgo/node-builtin-import -- Backup tests inspect files and open raw SQLite handles.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as DatabaseBackup from "./DatabaseBackup.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const makeRecordingSqliteClientLayer = () => {
  const opened: Array<NodeSqliteClient.SqliteClientConfig> = [];
  const layer = Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) => {
    opened.push(config);
    return NodeSqliteClient.layer(config);
  });
  return { opened, layer };
};

it.effect(
  "starts each memory database at the migration head without the previous user's writes",
  () =>
    Effect.gen(function* () {
      const inFreshDatabase = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const head = yield* sql<{
          readonly id: number;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
        assert.equal(head[0]?.id, BUILD_MIGRATION_HEAD);
        const settings = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        assert.equal(settings[0]?.foreign_keys, 1);

        // A reused connection or an image captured at teardown would fail the next CREATE.
        yield* sql`CREATE TABLE private_to_this_scope (id INTEGER PRIMARY KEY)`;
        yield* sql`PRAGMA foreign_keys = OFF`;
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));

      yield* inFreshDatabase;
      yield* inFreshDatabase;
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an existing database on a read-write worker connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-upgrade-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const recorded = makeRecordingSqliteClientLayer();

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, recorded.layer)),
        ),
      ),
    );
    expect(recorded.opened).toContainEqual(
      expect.objectContaining({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
      }),
    );
    expect(
      recorded.opened.some(
        (config) => config.filename === dbPath && config.writerWorker === true && !config.readonly,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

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
      const recorded = BUILD_MIGRATION_HEAD - 1;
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
        assert.equal(CliError.getUserMessage(opened.failure), opened.failure.message);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const recorded = makeRecordingSqliteClientLayer();
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig.pipe(Layer.provide(recorded.layer))),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(recorded.opened).toContainEqual(
        expect.objectContaining({ filename: dbPath, readonly: true }),
      );
      expect(recorded.opened.some((config) => !config.readonly)).toBe(false);
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
