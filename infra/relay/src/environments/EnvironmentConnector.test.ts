// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
// oxlint-disable-next-line eslint/no-restricted-imports -- The host health schema has no subpath, and tests never load in the Worker.
import { ServerHealth, SERVER_HEALTH_PATH } from "@t3tools/contracts";
import { RelayApi, RelayDpopClientAuth, RelayClientPrincipal } from "@t3tools/contracts/relay";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { makePgliteRelayDb } from "../../testkit/PGliteRelayDb.ts";
import { makeTestDpopKey } from "../../testkit/story/Crypto.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import { layerDpopClientApi } from "../http/Api.ts";

import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentConnector from "./EnvironmentConnector.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";

const cloudKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const settings = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  managedEndpointConnectorTokenKey: Redacted.make("unused"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make(cloudKeyPair.privateKey),
  cloudMintPublicKey: cloudKeyPair.publicKey,
  managedEndpointBaseDomain: "example.test",
  managedEndpointNamespace: undefined,
});

function layerConnectorTest(
  execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
  links: EnvironmentLinks.EnvironmentLinks["Service"],
) {
  return EnvironmentConnector.layer.pipe(
    Layer.provide(CloudMintSigner.layer),
    Layer.provide(NodeCryptoLayer.layer),
    Layer.provide(Layer.succeed(EnvironmentLinks.EnvironmentLinks, links)),
    Layer.provide(
      Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, makeAllocations()),
    ),
    Layer.provide(RelayConfiguration.layer(settings)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(execute))),
  );
}

function makeAllocations(): ManagedEndpointAllocations.ManagedEndpointAllocations["Service"] {
  const allocation: ManagedEndpointAllocations.ManagedEndpointAllocation = {
    userId: "user_123",
    environmentId: "env-connector-test",
    hostname: "env.example.test",
    tunnelId: "tunnel-id",
    tunnelName: "tunnel-name",
    dnsRecordId: "dns-record-id",
    readyAt: "2026-05-25T00:00:00.000Z",
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    updatedAt: "2026-05-25T00:00:00.000Z",
    generation: 1,
    tunnelReleasedAt: null,
    connectorToken: null,
  };
  return {
    getByTunnelName: () => Effect.die("unused getByTunnelName"),
    get: () => Effect.succeed(allocation),
    reserve: () => Effect.die("unused"),
    recordTunnel: () => Effect.die("unused"),
    recordDns: () => Effect.die("unused"),
    markReady: () => Effect.die("unused"),
    recordConnectorToken: () => Effect.die("unused"),
    enableRecovery: () => Effect.die("unused"),
    listByTunnelNames: () => Effect.die("unused"),
    claimRelease: () => Effect.die("unused"),
    withClaimedTunnel: () => Effect.die("unused"),
    claimDeprovision: () => Effect.die("unused"),
    removeClaimed: () => Effect.die("unused"),
  };
}

function makeLinks(environmentPublicKey: string): EnvironmentLinks.EnvironmentLinks["Service"] {
  return {
    upsert: () => Effect.void,
    listDeliveryUsersForEnvironment: () => Effect.succeed([]),
    listForUser: () => Effect.succeed([]),
    getForUser: () =>
      Effect.succeed({
        environmentId: "env-connector-test" as never,
        label: "Connector Test Environment",
        endpoint: {
          httpBaseUrl: "https://env.example.test/",
          wsBaseUrl: "wss://env.example.test/ws",
          providerKind: "cloudflare_tunnel",
        },
        linkedAt: "2026-05-25T00:00:00.000Z",
        environmentPublicKey,
      }),
    findActiveManagedForEnvironment: () => Effect.succeed([]),
    updateLiveActivityPreference: () => Effect.die("unexpected Live Activity preference update"),
    setHoldWebhooksWhileOffline: () => Effect.void,
    revokeForUser: () => Effect.succeed(false),
    pruneRevoked: Effect.succeed(0),
  };
}

const decodeHostReady = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ port: Schema.Int, publicKey: Schema.String })),
);

it.live("checks a local host through the relay status API and live signed host route", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env-connector-test");
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostFixture = yield* path.fromFileUrl(
      new URL("../../../../apps/server/benchmarks/fixtures/host-relay.fixture.ts", import.meta.url),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [hostFixture], {
        env: {
          SCENARIO_CLOUD_MINT_PUBLIC_KEY: cloudKeyPair.publicKey,
          SCENARIO_RELAY_ISSUER: settings.relayIssuer,
        },
        stderr: "inherit",
      }),
    );
    const readyPrefix = "SCENARIO_READY ";
    const ready = Option.getOrThrow(
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line.startsWith(readyPrefix)),
        Stream.runHead,
        Effect.timeout("30 seconds"),
      ),
    );
    const { port, publicKey: environmentPublicKey } = yield* decodeHostReady(
      ready.slice(readyPrefix.length),
    );
    const origin = `http://127.0.0.1:${port}`;
    const decodeHealth = Schema.decodeUnknownEffect(ServerHealth);
    const http = yield* HttpClient.HttpClient;
    const hostHealth = yield* http.get(origin + SERVER_HEALTH_PATH);
    expect(hostHealth.status).toBe(200);
    expect(hostHealth.headers["cache-control"]).toBe("no-store");
    expect(yield* hostHealth.json.pipe(Effect.flatMap(decodeHealth))).toMatchObject({
      status: "ok",
      eventLoop: { stallsTotal: 0 },
    });

    const connector = layerConnectorTest(
      (request) =>
        Effect.gen(function* () {
          expect(request.url).toBe("https://env.example.test/api/t3-connect/health");
          return yield* HttpClientRequest.setUrl(
            request,
            origin + new URL(request.url).pathname,
          ).pipe(
            http.execute,
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.orDie,
          );
        }),
      makeLinks(environmentPublicKey),
    );
    const database = yield* makePgliteRelayDb;
    const proofKey = makeTestDpopKey();
    const relayApi = HttpApiBuilder.layer(
      HttpApi.make("RelayApi").add(RelayApi.groups.dpopClient),
    ).pipe(
      Layer.provide(layerDpopClientApi),
      Layer.provide(connector),
      Layer.provide(DpopProofs.layer.pipe(Layer.provide(database.layer))),
      Layer.provide(
        Layer.succeed(RelayDpopClientAuth, {
          relayDpop: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user_123",
              token: "scenario-token",
              proofKeyThumbprint: proofKey.thumbprint,
              dpopScopes: ["environment:status"],
            }),
        }),
      ),
      Layer.provide(HttpServer.layerServices),
    );
    const relay = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(relayApi, { disableLogger: true })),
      (web) => Effect.promise(() => web.dispose()),
    );
    const statusUrl = `${settings.relayIssuer}/v1/environments/${environmentId}/status`;
    const proof = proofKey.signProof({
      method: "POST",
      url: statusUrl,
      iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
      accessToken: "scenario-token",
    });
    const response = yield* Effect.promise(() =>
      relay.handler(
        new Request(statusUrl, {
          method: "POST",
          headers: {
            host: new URL(statusUrl).host,
            authorization: "DPoP scenario-token",
            dpop: proof,
          },
        }),
      ),
    );
    const body = yield* Effect.promise(() => response.text());
    expect(response.status, body).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      environmentId,
      status: "online",
      descriptor: { environmentId, label: "Isolated scenario host" },
    });
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
);
