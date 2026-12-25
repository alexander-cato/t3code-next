import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { makeWithDefaults } from "drizzle-orm/effect-postgres";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import * as Command from "effect/cli/Command";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";

export const relayMigrationConfig = Effect.gen(function* () {
  const path = yield* Path.Path;
  return {
    migrationsFolder: yield* path.fromFileUrl(new URL("../migrations/postgres/", import.meta.url)),
    migrationsTable: "relay_migrations",
  };
});

const migration = Effect.gen(function* () {
  const config = yield* relayMigrationConfig;
  const db = yield* makeWithDefaults();
  yield* migrate(db, config);
  yield* Console.log("Relay Postgres migrations applied.");
}).pipe(
  Effect.provide(
    PgClient.layerConfig(
      Config.all({
        url: Config.NonEmptyString("RELAY_DATABASE_URL").pipe(Config.map(Redacted.make)),
      }),
    ),
  ),
);

if (import.meta.main) {
  Command.run(
    Command.make("migrate-postgres", {}, () => migration),
    { version: "0.0.0" },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
