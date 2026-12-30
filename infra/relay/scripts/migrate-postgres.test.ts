import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "@effect/vitest";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { relayDeliveryAttempts, relayEnvironmentLinks } from "../src/persistence/schema.ts";
import { relayMigrationConfig } from "./migrate-postgres.ts";

it.effect("migrates an operator's empty database and tolerates a repeated run", () =>
  Effect.gen(function* () {
    const pg = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create()),
      (client) => Effect.promise(() => client.close()),
    );
    const db = drizzle({ client: pg });
    const migrations = yield* relayMigrationConfig;
    yield* Effect.promise(() => migrate(db, migrations));
    yield* Effect.promise(() => migrate(db, migrations));
    expect(yield* Effect.promise(() => db.select().from(relayEnvironmentLinks))).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keys delivery attempts by job when skipped alerts left rows without one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pg = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create()),
      (client) => Effect.promise(() => client.close()),
    );
    const db = drizzle({ client: pg });
    const migrations = yield* relayMigrationConfig;
    const earlier = yield* fs.makeTempDirectoryScoped();
    for (const name of yield* fs.readDirectory(migrations.migrationsFolder)) {
      if (name >= "20261228095028") continue;
      yield* fs.copy(path.join(migrations.migrationsFolder, name), path.join(earlier, name));
    }
    yield* Effect.promise(() => migrate(db, { ...migrations, migrationsFolder: earlier }));
    yield* Effect.promise(() =>
      pg.exec(`INSERT INTO relay_delivery_attempts (id, created_at, kind, source_job_id, apns_reason)
        VALUES ('skipped', '2026-12-28T00:00:00.000Z', 'push_notification', NULL, 'Skipped.'),
               ('sent', '2026-12-28T00:00:00.000Z', 'push_notification', 'job-1', NULL)`),
    );

    yield* Effect.promise(() => migrate(db, migrations));

    const kept = yield* Effect.promise(() =>
      db
        .select({ id: relayDeliveryAttempts.id, job: relayDeliveryAttempts.sourceJobId })
        .from(relayDeliveryAttempts),
    );
    expect(kept).toEqual([{ id: "sent", job: "job-1" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
