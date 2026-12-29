import { useAtomValue } from "@effect/atom-react";
import {
  createComputerUseEnvironmentAtoms,
  sharedWindowApps,
} from "@t3tools/client-runtime/state/computer-use";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { serverEnvironment } from "./server.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";

export const computerUseEnvironment = createComputerUseEnvironmentAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
  connectedEnvironmentIdsAtom,
});

/** The apps whose Mac windows this thread's agent can use, for list rows. */
export const useThreadSharedApp = (
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): string | null =>
  useAtomValue(computerUseEnvironment.environmentShare(environmentId), (share) =>
    share !== null && share.threadId === threadId ? sharedWindowApps(share.windows) : null,
  );
