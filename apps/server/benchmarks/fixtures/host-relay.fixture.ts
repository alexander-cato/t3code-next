// oxlint-disable-next-line effecttsgo/node-builtin-import -- The Node HTTP server layer requires a createServer factory.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as ServerAuth from "../../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../src/auth/http.ts";
import * as SecretStore from "../../src/auth/ServerSecretStore.ts";
import * as HostConfig from "../../src/config.ts";
import * as HostCloudLink from "../../src/cloud/CloudLink.ts";
import * as HostConnect from "../../src/cloud/http.ts";
import * as HostKeys from "../../src/cloud/environmentKeys.ts";
import * as HostCloudConfig from "../../src/cloud/config.ts";
import * as HostTokens from "../../src/cloud/CliTokenManager.ts";
import * as HostReachability from "../../src/cloud/ConnectReachability.ts";
import * as HostEndpoint from "../../src/cloud/ManagedEndpointRuntime.ts";
import * as HostEnvironment from "../../src/environment/ServerEnvironment.ts";
import * as HostHttp from "../../src/http.ts";
import * as HostPolicy from "../../src/policy/ManagedPolicy.ts";
import * as HostSqlite from "../../src/persistence/Sqlite.ts";
import * as HostRelay from "../../src/relay/AgentAwarenessRelay.ts";
import * as HostSettings from "../../src/serverSettings.ts";
import * as HostEventLoop from "../../src/observability/EventLoopMonitor.ts";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const encodeHostReady = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ port: Schema.Int, publicKey: Schema.String })),
);

const run = Effect.gen(function* () {
  const cloudMintPublicKey = yield* Config.String("SCENARIO_CLOUD_MINT_PUBLIC_KEY");
  const relayIssuer = yield* Config.String("SCENARIO_RELAY_ISSUER");
  const environmentId = EnvironmentId.make("env-connector-test");
  const key = yield* Deferred.make<string>();
  const descriptor = {
    environmentId,
    label: "Isolated scenario host",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: false },
  } as const;
  const setup = Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* SecretStore.ServerSecretStore;
      const encoder = new TextEncoder();
      const { publicKey } = yield* HostKeys.EnvironmentSigningKey;
      yield* secrets.set(HostCloudConfig.CLOUD_MINT_PUBLIC_KEY, encoder.encode(cloudMintPublicKey));
      yield* secrets.set(HostCloudConfig.CLOUD_LINKED_USER_ID, encoder.encode("user_123"));
      yield* secrets.set(HostCloudConfig.RELAY_ISSUER_SECRET, encoder.encode(relayIssuer));
      yield* Deferred.succeed(key, publicKey);
    }),
  );
  const routes = Layer.mergeAll(
    setup,
    HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentHttpApi.groups.connect)).pipe(
      Layer.provide(HostConnect.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
    HostHttp.layerServerHealthRoute,
  ).pipe(
    Layer.provide(HostCloudLink.layer),
    Layer.provide(HostEventLoop.layer),
    Layer.provide(HostSettings.ServerSettingsService.layerTest()),
    Layer.provide(HostKeys.layer),
    Layer.provide(ServerAuth.layer),
    Layer.provide([
      HostPolicy.layerTest(),
      HostSqlite.layerMemory,
      HostEnvironment.layerIdentity,
      Layer.mock(HostEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.succeed(descriptor),
      }),
      Layer.mock(HostReachability.ConnectReachability)({ latest: () => Effect.succeedNone }),
      Layer.mock(HostEndpoint.CloudManagedEndpointRuntime)({
        withLinkStateLock: (effect) => effect,
      }),
      Layer.mock(HostTokens.CloudCliTokenManager)({}),
      Layer.mock(HostRelay.AgentAwarenessRelay)({}),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected external request")),
      ),
    ]),
    Layer.provideMerge(SecretStore.layer),
    Layer.provide(HostConfig.layerTest(process.cwd(), { prefix: "t3-host-relay-scenario-" })),
    Layer.provide(NodeCrypto.layer),
    Layer.orDie,
  );

  // The ready line is written after the routes, fixture secrets, and listener are all ready.
  const server = HttpRouter.serve(routes, { disableLogger: true }).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(NodeHttp.createServer, {
        host: "127.0.0.1",
        port: 0,
        gracefulShutdownTimeout: 0,
      }),
    ),
    Layer.provide(NodeServices.layer),
    Layer.tap((context) =>
      Effect.gen(function* () {
        const { address } = Context.get(context, HttpServer.HttpServer);
        if (typeof address === "string" || !("port" in address)) {
          return yield* Effect.die("Expected a local TCP address");
        }
        const publicKey = yield* Deferred.await(key);
        const ready = yield* encodeHostReady({ port: address.port, publicKey });
        yield* Console.log(`SCENARIO_READY ${ready}`);
      }),
    ),
  );
  return yield* Layer.launch(server);
});

if (import.meta.main) NodeRuntime.runMain(run);
