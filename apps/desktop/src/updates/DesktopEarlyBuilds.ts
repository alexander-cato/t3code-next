/**
 * DesktopEarlyBuilds - signed builds a job on this Mac puts in `<home>/early-builds` before they
 * reach the public feed. The folder is a generic electron-updater feed, served over loopback
 * because electron-updater only downloads over HTTP.
 *
 * @module DesktopEarlyBuilds
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.make takes `NodeHttp.createServer`
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpStaticServer from "effect/http/HttpStaticServer";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";

export interface EarlyBuild {
  readonly version: string;
  readonly feedUrl: string;
}

export class DesktopEarlyBuilds extends Context.Service<
  DesktopEarlyBuilds,
  { readonly find: Effect.Effect<Option.Option<EarlyBuild>> }
>()("@t3tools/desktop/updates/DesktopEarlyBuilds") {}

const { logWarning } = DesktopObservability.makeComponentLogger("desktop-early-builds");

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const scope = yield* Scope.Scope;
  const directory = environment.path.join(environment.baseDir, "early-builds");

  const feedUrl = yield* Effect.gen(function* () {
    const server = yield* NodeHttpServer.make(NodeHttp.createServer, {
      host: "127.0.0.1",
      port: 0,
      gracefulShutdownTimeout: Duration.zero,
    });
    const files = yield* HttpStaticServer.make({ root: directory, index: undefined });
    yield* server.serve(files.pipe(Effect.catch(HttpServerRespondable.toResponse)));
    return HttpServer.formatAddress(server.address);
  }).pipe(
    Effect.provide(NodeHttpServer.layerHttpServices),
    Scope.provide(scope),
    Effect.tapError((error) =>
      logWarning("could not serve early builds", { errorTag: error._tag }),
    ),
    Effect.option,
    Effect.cached,
  );

  const find = Effect.gen(function* () {
    const manifest = yield* fileSystem.readFileString(
      environment.path.join(directory, "nightly-mac.yml"),
    );
    const version = /^version: (\S+)$/m.exec(manifest)?.[1];
    const archive = /^path: (\S+)$/m.exec(manifest)?.[1];
    if (version === undefined || archive === undefined) return Option.none<EarlyBuild>();
    if (!(yield* fileSystem.exists(environment.path.join(directory, archive)))) {
      return Option.none<EarlyBuild>();
    }
    return Option.map(yield* feedUrl, (url): EarlyBuild => ({ version, feedUrl: url }));
  }).pipe(
    Effect.orElseSucceed(() => Option.none<EarlyBuild>()),
    Effect.withSpan("desktop.earlyBuilds.find"),
  );

  return DesktopEarlyBuilds.of({
    find: environment.platform === "darwin" ? find : Effect.succeedNone,
  });
});

export const layer = Layer.effect(DesktopEarlyBuilds, make);

export const layerTest = (find: Effect.Effect<Option.Option<EarlyBuild>> = Effect.succeedNone) =>
  Layer.succeed(DesktopEarlyBuilds, { find });
