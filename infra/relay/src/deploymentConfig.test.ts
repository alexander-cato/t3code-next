import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import { describe, expect, it } from "@effect/vitest";
import { isForkOtlpEndpoint } from "@t3tools/shared/forkTelemetry";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RelayDatabase } from "./db.ts";

import { isManagedEndpointHostname } from "./deploymentConfig.ts";
import { relayObservabilityDatasets } from "./observability.ts";
import { RelayDeploymentConfig } from "./zone.ts";

describe("fork relay deployment", () => {
  const config = {
    RELAY_HYPERDRIVE_ID: "a".repeat(32),
    RELAY_API_ZONE_NAME: "fork.example.test",
    RELAY_TUNNEL_ZONE_NAME: "tunnels.fork.example.test",
    RELAY_DOMAIN: "connect.fork.example.test",
  };
  const fixture = (stage: string, env: Readonly<Record<string, string>>) => {
    const stack = { name: "T3CodeRelay", stage, resources: {}, bindings: {}, actions: {} };
    const noProviders = {
      kind: "ProviderCollection" as const,
      get: () => undefined,
      providers: {},
    };
    return {
      stack,
      provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(Alchemy.Stack, stack),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(Cloudflare.Providers, noProviders),
              Layer.succeed(Drizzle.Providers, noProviders),
              Layer.succeed(Planetscale.Providers, noProviders),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
            ),
          ),
        ),
    };
  };

  it.effect(
    "uses an external database and its own zones without provisioning a PlanetScale resource",
    () =>
      Effect.gen(function* () {
        const { stack, provide } = fixture("fork", config);
        const [deployment, db] = yield* provide(Effect.all([RelayDeploymentConfig, RelayDatabase]));
        expect(deployment).toMatchObject({
          relayPublicOrigin: "https://connect.fork.example.test",
          ownsZones: true,
        });
        expect(db.hyperdrive.LogicalId).toBe(config.RELAY_HYPERDRIVE_ID);
        expect(db.databaseName).toBeUndefined();
        expect(stack.resources).toEqual({});
      }),
  );

  it.effect("rejects malformed IDs and protects the existing production database binding", () =>
    Effect.gen(function* () {
      const invalid = fixture("fork", { ...config, RELAY_HYPERDRIVE_ID: "incorrect" });
      yield* invalid.provide(RelayDeploymentConfig).pipe(Effect.flip);
      const production = fixture("prod", config);
      const failure = yield* production.provide(RelayDatabase).pipe(Effect.flip);
      expect(failure.message).toContain(
        "RELAY_HYPERDRIVE_ID requires a separate relay stage from prod.",
      );
    }),
  );

  it.effect(
    "provisions only explicitly named observability datasets that fork clients accept",
    () =>
      Effect.gen(function* () {
        const absent = fixture("fork", config);
        expect(yield* absent.provide(relayObservabilityDatasets("fork", true))).toBeUndefined();

        const upstream = fixture("fork", {
          ...config,
          RELAY_OBSERVABILITY_DATASET_PREFIX: "t3-code",
        });
        yield* upstream.provide(relayObservabilityDatasets("fork", true)).pipe(Effect.flip);

        const configured = fixture("fork", {
          ...config,
          RELAY_OBSERVABILITY_DATASET_PREFIX: "my-fork",
        });
        const datasets = yield* configured.provide(relayObservabilityDatasets("fork", true));
        expect(datasets).toEqual({
          traces: "my-fork-relay-traces-fork",
          logs: "my-fork-mobile-logs-fork",
          metrics: "my-fork-mobile-metrics-fork",
        });
        expect(
          isForkOtlpEndpoint("https://api.axiom.co/v1/traces", {
            "x-axiom-dataset": datasets?.traces ?? "",
          }),
        ).toBe(true);
      }),
  );
});

describe("managed endpoint names", () => {
  it("rejects hostnames outside the relay zone", () => {
    expect(isManagedEndpointHostname("internal.example.net", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("example.com.attacker.test", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("dev-julius.example.com.", "example.com")).toBe(false);
  });
});
