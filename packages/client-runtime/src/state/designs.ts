import { WS_METHODS } from "@t3tools/contracts/rpc";

import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** A project's design library and the designs in it, kept beside orchestration on the server. */
export function createDesignEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // Edits to one design go out in order, so a slow early edit never lands after a later one.
  const editScheduler = createAtomCommandScheduler();
  return {
    library: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:designs:library",
      tag: WS_METHODS.designsSubscribeLibrary,
    }),
    design: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:designs:live",
      tag: WS_METHODS.designsSubscribe,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:designs:create",
      tag: WS_METHODS.designsCreate,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:designs:update",
      tag: WS_METHODS.designsUpdate,
      scheduler: editScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:${input.designId}`,
      },
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:designs:delete",
      tag: WS_METHODS.designsDelete,
    }),
  };
}
