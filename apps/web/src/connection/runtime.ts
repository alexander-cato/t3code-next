import * as ClientState from "@t3tools/client-runtime/state/client-state";
import {
  Connection,
  type ConnectionDriver,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import type { ServerConfigSubscriptionOptions } from "@t3tools/client-runtime/state/server";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";

import { isGuestPage } from "../guestPage";
import { isLocalEnvironmentDisabled } from "../localEnvironment";

import * as Runtime from "../lib/runtime";
import * as BackgroundActivityReporter from "../lib/backgroundActivityReporter";
import * as ConnectionPlatform from "./platform";

/** Only the local machine's environment feeds theme palettes; skip remote theme streams unless local is off and host lookup runs asynchronously. */
export function shouldSubscribeEnvironmentThemes(target: ConnectionTarget): boolean {
  return target._tag === "PrimaryConnectionTarget" || isLocalEnvironmentDisabled();
}

export const WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS = {
  keybindingsOverridesOnly: true,
  sparseSettings: true,
  environmentThemes: shouldSubscribeEnvironmentThemes,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} satisfies ServerConfigSubscriptionOptions;

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerSnapshotLoader = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
  PullRequestDiffLoader.layer,
  Layer.succeed(ClientCapabilities.TimelineHistoryGaps, true),
);

const layerClientState = ClientState.layer();

type ConnectionLayerSource =
  | typeof layerClientState
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivityReporter.layerObserver
  | typeof BackgroundActivityReporter.layer;

/** Opens the app's connections in place of the network when set. Tests run environments in process. */
export const connectionDriverAtom = Atom.make<ConnectionDriver["Service"] | undefined>(
  undefined,
).pipe(Atom.keepAlive, Atom.withLabel("web-connection-driver"));

const layerConnection = (driver: ConnectionDriver["Service"] | undefined) =>
  BackgroundActivityReporter.layer.pipe(
    Layer.provideMerge(
      layerClientState.pipe(
        Layer.provideMerge(layerSnapshotLoader),
        Layer.provideMerge(
          Connection.layerWithOptions({
            ...WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
            pingInterval: "10 seconds",
            ...(driver === undefined ? {} : { driver }),
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Runtime.layer,
            layerProvidedConnectionPlatform,
            BackgroundActivityReporter.layerObserver,
          ),
        ),
      ),
    ),
  );

/**
 * A guest has no session here. Building the connection would open the page origin's environment
 * with whatever cookie this browser holds, plus every environment saved in it, so on the guest
 * page the runtime fails to build and every atom on it keeps its empty value.
 */
const layerForPage = (driver: ConnectionDriver["Service"] | undefined) =>
  Layer.unwrap(
    Effect.suspend((): Effect.Effect<ReturnType<typeof layerConnection>> =>
      isGuestPage()
        ? Effect.die(new Error("The guest page has no environment connection."))
        : Effect.succeed(layerConnection(driver)),
    ),
  );

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = Atom.runtime((get) => layerForPage(get(connectionDriverAtom)));
