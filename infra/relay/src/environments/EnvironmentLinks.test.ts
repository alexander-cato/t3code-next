import * as NodeServices from "@effect/platform-node/NodeServices";

import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { PgDialect } from "drizzle-orm/pg-core";

import { relayMigrationConfig } from "../../scripts/migrate-postgres.ts";

import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { SQL } from "drizzle-orm";

describe("EnvironmentLinks", () => {
  it.effect("updates Live Activities only on the matching active link", () =>
    Effect.gen(function* () {
      const pg = yield* Effect.acquireRelease(
        Effect.promise(() => PGlite.create()),
        (client) => Effect.promise(() => client.close()),
      );
      const db = drizzle({ client: pg });
      const migrations = yield* relayMigrationConfig;
      yield* Effect.promise(() => migrate(db, migrations));
      yield* Effect.promise(() => migrate(db, migrations));
      const matching = { userId: "user-1", environmentId: "env-1", environmentPublicKey: "key-1" };
      const revoked = { ...matching, environmentId: "revoked-env" };
      const timestamp = "2026-01-01T00:00:00.000Z";
      const rows = [
        matching,
        { ...matching, userId: "user-2" },
        { ...matching, environmentId: "env-2" },
        { ...matching, userId: "user-3", environmentPublicKey: "key-2" },
        { ...revoked, revokedAt: timestamp },
      ];
      yield* Effect.promise(() =>
        db.insert(relayEnvironmentLinks).values(
          rows.map((row) => ({
            ...row,
            endpointHttpBaseUrl: "https://environment.test",
            endpointWsBaseUrl: "wss://environment.test",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: timestamp,
            updatedAt: timestamp,
          })),
        ),
      );
      // PGlite returns promises where the production Drizzle driver returns Effects.
      const effectDb = {
        update: (table: typeof relayEnvironmentLinks) => ({
          set: (values: Partial<typeof relayEnvironmentLinks.$inferInsert>) => ({
            where: (condition: SQL | undefined) => ({
              returning: (fields: { environmentId: typeof relayEnvironmentLinks.environmentId }) =>
                Effect.promise(() =>
                  db.update(table).set(values).where(condition).returning(fields),
                ),
            }),
          }),
        }),
      } as unknown as RelayDb.RelayDb["Service"];
      const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
        Effect.provide(
          EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, effectDb))),
        ),
      );
      expect(
        yield* links.updateLiveActivityPreference({ ...matching, liveActivitiesEnabled: false }),
      ).toBe(true);
      expect(
        yield* links.updateLiveActivityPreference({
          ...matching,
          environmentPublicKey: "key-2",
          liveActivitiesEnabled: false,
        }),
      ).toBe(false);
      expect(
        yield* links.updateLiveActivityPreference({ ...revoked, liveActivitiesEnabled: false }),
      ).toBe(false);

      const updated = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
      expect(
        updated
          .filter((row) => !row.liveActivitiesEnabled)
          .map(({ userId, environmentId }) => ({
            userId,
            environmentId,
          })),
      ).toEqual([{ userId: matching.userId, environmentId: matching.environmentId }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect("revokes only the active link owned by the requesting user", () => {
    const updateValues: Array<Record<string, unknown>> = [];
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      update: (table: unknown) => {
        expect(table).toBe(relayEnvironmentLinks);
        return {
          set: (values: Record<string, unknown>) => {
            updateValues.push(values);
            return {
              where: (condition: unknown) => {
                whereConditions.push(condition);
                return {
                  returning: () => {
                    return Effect.succeed([{ environmentId: "env-1" }]);
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const revoked = yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
      });

      expect(revoked).toBe(true);
      expect(updateValues).toHaveLength(1);
      expect(updateValues[0]?.revokedAt).toEqual(updateValues[0]?.updatedAt);
      expect(typeof updateValues[0]?.revokedAt).toBe("string");
      expect(whereConditions).toHaveLength(1);

      const dialect = new PgDialect();
      const query = dialect.sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain('"relay_environment_links"."user_id" = $1');
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $2');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual(["user-1", "env-1"]);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

  it.effect(
    "prunes links revoked over 30 days ago unless their tunnel teardown is still owed",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-06-01T00:00:00.000Z");
        yield* TestClock.setTime(now);
        const daysAgo = (days: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(now - days * 86_400_000));
        const { db, layer } = yield* makePgliteRelayDb;
        const link = (environmentId: string, revokedAt: string | null) => ({
          userId: "user-1",
          environmentId,
          environmentPublicKey: "key-1",
          endpointHttpBaseUrl: "https://environment.test",
          endpointWsBaseUrl: "wss://environment.test",
          endpointProviderKind: "cloudflare_tunnel",
          revokedAt,
          createdAt: daysAgo(90),
          updatedAt: revokedAt ?? daysAgo(90),
        });
        yield* Effect.promise(() =>
          db
            .insert(relayEnvironmentLinks)
            .values([
              link("old-revoked", daysAgo(31)),
              link("owed-teardown", daysAgo(31)),
              link("recently-revoked", daysAgo(29)),
              link("active", null),
            ]),
        );
        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            userId: "user-1",
            environmentId: "owed-teardown",
            hostname: "owed.example",
            tunnelName: "owed-tunnel",
            createdAt: daysAgo(90),
            updatedAt: daysAgo(40),
          }),
        );
        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layer))),
        );

        expect(yield* links.pruneRevoked).toBe(1);
        const remaining = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
        expect(remaining.map((row) => row.environmentId).toSorted()).toEqual([
          "active",
          "owed-teardown",
          "recently-revoked",
        ]);
      }),
  );
});
