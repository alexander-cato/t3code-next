import { type ComputerUseShare } from "@t3tools/contracts/hostComputerUse";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const NO_THREADS: ReadonlySet<string> = new Set();

export function createComputerUseEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  },
) {
  const share = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:computer-use:share",
    tag: WS_METHODS.subscribeComputerUseShare,
  });
  const environmentShare = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ComputerUseShare | null => {
      const config = get(options.configValueAtom(environmentId));
      if (config?.environment.capabilities.computerUseShares !== true) return null;
      return AsyncResult.getOrElse(get(share({ environmentId, input: {} })), () => null);
    }).pipe(Atom.withLabel(`environment-data:computer-use:current-share:${environmentId}`)),
  );
  return {
    /** The one share an environment can have, whichever thread has it. */
    environmentShare,
    /** Every thread with a window, by `scopedThreadKey`. Lists keep these in view. */
    sharedThreadKeysAtom: Atom.make((get): ReadonlySet<string> => {
      const keys = get(options.connectedEnvironmentIdsAtom).flatMap((environmentId) => {
        const current = get(environmentShare(environmentId));
        return current === null
          ? []
          : [scopedThreadKey(scopeThreadRef(environmentId, current.threadId))];
      });
      return keys.length === 0 ? NO_THREADS : new Set(keys);
    }).pipe(Atom.withLabel("environment-data:computer-use:shared-threads")),
    /** The windows shared with one thread, by `scopedThreadKey`; null while none are. */
    threadShare: Atom.family((threadKey: string) =>
      Atom.make((get): ComputerUseShare | null => {
        const ref = parseScopedThreadKey(threadKey);
        if (ref === null) return null;
        const current = get(environmentShare(ref.environmentId));
        return current?.threadId === ref.threadId ? current : null;
      }).pipe(Atom.withLabel(`environment-data:computer-use:thread-share:${threadKey}`)),
    ),
    stopShare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer-use:stop-share",
      tag: WS_METHODS.computerUseStopShare,
    }),
  };
}
