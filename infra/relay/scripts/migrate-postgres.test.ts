import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "@effect/vitest";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as Effect from "effect/Effect";

import { relayEnvironmentLinks } from "../src/persistence/schema.ts";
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
