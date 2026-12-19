// oxlint-disable effecttsgo/node-builtin-import -- SQLite backup and streaming gzip use native APIs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const ARCHIVE_NAME = /^\d{13}-[A-Za-z0-9]{6}\.sqlite\.gz$/;
const SNAPSHOT_STAGE = /^\.snapshot-[A-Za-z0-9]{6}$/;
const RETAINED_BACKUPS = 5;

export class DatabaseBackupError extends Schema.TaggedError<DatabaseBackupError>()(
  "DatabaseBackupError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not save a pre-migration backup in ${this.path}. Check available disk space and permissions, then retry.`;
  }
}

export class DatabaseRestoreError extends Schema.TaggedError<DatabaseRestoreError>()(
  "DatabaseRestoreError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not restore the database from ${this.path}. Check that the gzip archive is intact and no other CCode process has the database open.`;
  }
}

class DatabaseIntegrityError extends Schema.TaggedError<DatabaseIntegrityError>()(
  "DatabaseIntegrityError",
  { checks: Schema.Int },
) {}

class DatabaseFileError extends Schema.TaggedError<DatabaseFileError>()("DatabaseFileError", {
  operation: Schema.Literals(["copy", "publish", "sync", "extract", "guard", "install"]),
  cause: Schema.Defect(),
}) {}

const verifyDatabase = Effect.fn("DatabaseBackup.verifyDatabase")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly quick_check: string }>`PRAGMA quick_check`;
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    return yield* new DatabaseIntegrityError({ checks: rows.length });
  }
});

export const verifyFile = (filename: string) =>
  Effect.flatMap(SqlClient.SqlClient, verifyDatabase).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename, readonly: true, writerWorker: true })),
  );

const copyDatabase = (source: string, destination: string) =>
  Effect.tryPromise({
    try: async () => {
      using reader = new NodeSqlite.DatabaseSync(source, { readOnly: true });
      await NodeSqlite.backup(reader, destination);
    },
    catch: (cause) => new DatabaseFileError({ operation: "copy", cause }),
  });

export const SqliteBackup = Context.Reference<typeof NodeSqlite.backup>(
  "t3/persistence/DatabaseBackup/SqliteBackup",
  { defaultValue: () => NodeSqlite.backup },
);

export const guardReplacement = Effect.fn("DatabaseBackup.guardReplacement")(function* (
  databasePath: string,
) {
  const backup = yield* SqliteBackup;
  const observer = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new NodeSqlite.DatabaseSync(databasePath, { timeout: 0 }),
      catch: (cause) => new DatabaseFileError({ operation: "guard", cause }),
    }),
    (observer) => Effect.sync(() => observer.close()),
  );
  const { dataVersion, before } = yield* Effect.try({
    try: () => {
      if (observer.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
        throw new Error("Database replacement requires WAL");
      }
      const dataVersion = observer.prepare("PRAGMA data_version");
      const before = dataVersion.get()?.data_version;
      if (typeof before !== "number") throw new Error("Missing database version");
      return { dataVersion, before };
    },
    catch: (cause) => new DatabaseFileError({ operation: "guard", cause }),
  });
  return (source: string) =>
    Effect.tryPromise({
      try: async () => {
        using reader = new NodeSqlite.DatabaseSync(source, { readOnly: true });
        const pages = Number(reader.prepare("PRAGMA page_count").get()?.page_count);
        if (!Number.isSafeInteger(pages) || pages < 2) {
          throw new Error("Database replacement requires at least two pages");
        }
        // The first partial step holds SQLite's destination write lock. WAL lets the observer
        // check for earlier commits under that lock. Throwing aborts the unfinished backup.
        let checked = false;
        await backup(reader, databasePath, {
          rate: Math.min(256, pages - 1),
          progress: () => {
            if (checked) return;
            if (dataVersion.get()?.data_version !== before) {
              throw new Error("Database changed while the replacement was being prepared");
            }
            checked = true;
          },
        });
      },
      catch: (cause) => new DatabaseFileError({ operation: "install", cause }),
    }).pipe(Effect.uninterruptible);
});

async function syncPath(path: string, directory = false) {
  const handle = await NodeFSP.open(path, directory ? "r" : "r+");
  try {
    await handle.sync();
  } catch (cause) {
    if (!directory || (cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
  } finally {
    await handle.close();
  }
}

const archiveDirectory = (path: Path.Path, dbPath: string) =>
  path.join(path.dirname(dbPath), `${path.basename(dbPath)}.backups`);

const hasAttempt = (sql: SqlClient.SqlClient) =>
  sql`SELECT 1 FROM sqlite_schema WHERE name = 't3_pending_migration_backup' AND type = 'table'`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

export const finish = Effect.fn("DatabaseBackup.finish")(function* (sql: SqlClient.SqlClient) {
  if (yield* hasAttempt(sql)) yield* sql`DROP TABLE t3_pending_migration_backup`;
});

export const prepare = Effect.fn("DatabaseBackup.prepare")(function* (
  databasePath: string,
  targetMigration: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const directory = archiveDirectory(path, databasePath);
  return yield* Effect.gen(function* () {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.remove(path.join(directory, "pending"), { force: true });
    const entries = yield* fs.readDirectory(directory);
    const archives = entries
      .filter((entry) => ARCHIVE_NAME.test(entry))
      .sort()
      .reverse();
    // The caller owns the database, so staging left by an interrupted snapshot is obsolete.
    for (const entry of entries.filter((entry) => SNAPSHOT_STAGE.test(entry))) {
      yield* fs.remove(path.join(directory, entry), { recursive: true, force: true });
    }
    const hasPending = yield* hasAttempt(sql);
    const [attempt] = hasPending
      ? yield* sql<{ readonly archive: string }>`
          SELECT archive FROM t3_pending_migration_backup WHERE target = ${targetMigration}
        `
      : [];
    let archiveName = attempt?.archive;
    if (archiveName === undefined) {
      if (hasPending) yield* finish(sql);
      const stage = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".snapshot-" });
      const snapshot = path.join(stage, "snapshot.sqlite");
      const gzip = path.join(stage, "snapshot.gz");
      const previous = Number(archives[0]?.slice(0, 13) ?? 0);
      const timestamp = Math.max(yield* Clock.currentTimeMillis, previous + 1);
      const time = timestamp.toString().padStart(13, "0");
      const name = `${time}-${path.basename(stage).slice(".snapshot-".length)}.sqlite.gz`;
      yield* copyDatabase(databasePath, snapshot);
      yield* verifyFile(snapshot);
      yield* Effect.tryPromise({
        try: async () => {
          await NodeStreamPromises.pipeline(
            NodeFS.createReadStream(snapshot),
            NodeZlib.createGzip(),
            NodeFS.createWriteStream(gzip, { flags: "wx", mode: 0o600 }),
          );
          await syncPath(gzip);
          await NodeFSP.rename(gzip, path.join(directory, name));
        },
        catch: (cause) => new DatabaseFileError({ operation: "publish", cause }),
      });
      archiveName = name;
    } else {
      if (!archives.includes(archiveName)) {
        return yield* new DatabaseRestoreError({
          path: directory,
          cause: "Pending archive is missing",
        });
      }
      const archive = path.join(directory, archiveName);
      yield* Effect.logWarning("Restoring database before retrying interrupted migrations", {
        archive,
      });
      yield* restoreArchive(databasePath, archive);
    }
    yield* Effect.tryPromise({
      try: async () => {
        await syncPath(directory, true);
        await syncPath(path.dirname(directory), true);
      },
      catch: (cause) => new DatabaseFileError({ operation: "sync", cause }),
    });

    // An older launcher restoring the pre-trial SQLite files rolls back this token too.
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TABLE t3_pending_migration_backup (target TEXT NOT NULL, archive TEXT NOT NULL)`;
        yield* sql`INSERT INTO t3_pending_migration_backup VALUES (${targetMigration}, ${archiveName})`;
      }),
    );

    const older = archives.filter((entry) => entry !== archiveName).slice(RETAINED_BACKUPS - 1);
    for (const entry of older) {
      yield* fs.remove(path.join(directory, entry), { force: true });
    }
    return path.join(directory, archiveName);
  }).pipe(
    Effect.scoped,
    Effect.uninterruptible,
    Effect.mapError((cause) =>
      cause._tag === "DatabaseRestoreError"
        ? cause
        : new DatabaseBackupError({ path: directory, cause }),
    ),
  );
});

const restoreArchive = Effect.fn("DatabaseBackup.restoreArchive")(
  function* (databasePath: string, archivePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const install = (yield* fs.exists(databasePath))
      ? yield* guardReplacement(databasePath)
      : (source: string) =>
          Effect.tryPromise({
            try: async () => {
              await syncPath(source);
              await NodeFSP.link(source, databasePath);
              await syncPath(path.dirname(databasePath), true);
            },
            catch: (cause) => new DatabaseFileError({ operation: "publish", cause }),
          });
    const stage = yield* fs.makeTempDirectoryScoped({
      directory: path.dirname(databasePath),
      prefix: ".restore-",
    });
    const snapshot = path.join(stage, "snapshot.sqlite");
    yield* Effect.tryPromise({
      try: () =>
        NodeStreamPromises.pipeline(
          NodeFS.createReadStream(archivePath),
          NodeZlib.createGunzip(),
          NodeFS.createWriteStream(snapshot, { flags: "wx", mode: 0o600 }),
        ),
      catch: (cause) => new DatabaseFileError({ operation: "extract", cause }),
    });
    yield* verifyFile(snapshot);
    yield* install(snapshot);
    yield* verifyFile(databasePath);
  },
  (effect, _databasePath, archivePath) =>
    effect.pipe(
      Effect.scoped,
      Effect.uninterruptible,
      Effect.mapError((cause) => new DatabaseRestoreError({ path: archivePath, cause })),
    ),
);

export const restore = Effect.fn("DatabaseBackup.restore")(function* (
  databasePath: string,
  archivePath: string,
) {
  yield* restoreArchive(databasePath, archivePath);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs
    .remove(path.join(archiveDirectory(path, databasePath), "pending"), { force: true })
    .pipe(Effect.ignore({ log: true }));
}, Effect.uninterruptible);
