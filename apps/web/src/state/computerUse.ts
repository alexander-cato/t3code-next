import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createComputerUseEnvironmentAtoms,
  sharedWindowApps,
} from "@t3tools/client-runtime/state/computer-use";
import {
  type ComputerUseShare,
  type HostComputerUseBridge,
  type HostComputerUseSession,
} from "@t3tools/contracts/hostComputerUse";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState, useSyncExternalStore } from "react";

import { getHostComputerUseBridge } from "../components/settings/ComputerUseSettings.logic";
import { connectionAtomRuntime } from "../connection/runtime";
import { useThreadShell } from "./entities";
import { usePrimaryEnvironmentId } from "./environments";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

export const computerUseEnvironment = createComputerUseEnvironmentAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
});

const NO_SHARE_ATOM = Atom.make<ComputerUseShare | null>(null);

let session: HostComputerUseSession | null = null;
let disconnect: (() => void) | undefined;
const listeners = new Set<() => void>();

function setSession(next: HostComputerUseSession | null) {
  session = next;
  for (const listener of listeners) listener();
}

function connect(bridge: HostComputerUseBridge): (() => void) | undefined {
  let current = true;
  let pushed = false;
  const stop = bridge.onSessionChange?.((next) => {
    pushed = true;
    setSession(next);
  });
  if (stop === undefined) return undefined;
  void bridge.getState().then(
    (state) => {
      // A change pushed while this read ran is newer than its answer.
      if (current && !pushed) setSession(state.session);
    },
    () => undefined,
  );
  return () => {
    current = false;
    stop();
  };
}

/** Follows the session this desktop app runs. Computer use pushes every change, so nothing polls. */
function subscribeHostComputerUseSession(listener: () => void): () => void {
  listeners.add(listener);
  const bridge = getHostComputerUseBridge();
  if (disconnect === undefined && bridge) disconnect = connect(bridge);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    disconnect?.();
    disconnect = undefined;
    session = null;
  };
}

const readHostComputerUseSession = () => session;

/**
 * Whether a session's thread finished while it had the session. A settled thread can be given one:
 * the message being sent reopens it, a moment after the window is shared. `finished` is null while
 * the thread is not loaded, which says nothing about whether it was open.
 */
export function makeFinishedWhileShared() {
  let openSession: string | undefined;
  return (sessionId: string | undefined, finished: boolean | null): boolean => {
    if (finished === false) openSession = sessionId;
    return finished === true && sessionId !== undefined && openSession === sessionId;
  };
}

/**
 * Ends this app's share once its thread is finished. The thread's server does this too; this copy
 * covers a server that cannot. A thread that is not listed may only be unloaded, so it says nothing.
 */
export function HostComputerUseShareGuard() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const shared = useSyncExternalStore(subscribeHostComputerUseSession, readHostComputerUseSession);
  const thread = useThreadShell(
    primaryEnvironmentId !== null && shared?.threadId !== undefined
      ? scopeThreadRef(primaryEnvironmentId, ThreadId.make(shared.threadId))
      : null,
  );
  const finished =
    thread === null
      ? null
      : thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.settledOverride === "settled";
  const sharedId = shared?.threadId === undefined ? undefined : shared.id;
  const [finishedWhileShared] = useState(makeFinishedWhileShared);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the desktop's session when its thread ends, which any client can cause
  useEffect(() => {
    if (finishedWhileShared(sharedId, finished)) {
      void getHostComputerUseBridge()
        ?.stop()
        .catch(() => undefined);
    }
  }, [finished, finishedWhileShared, sharedId]);
  return null;
}

/** Whether this window can list this Mac's windows and share one with `environmentId`'s threads. */
export function useSharesHostWindows(environmentId: EnvironmentId): boolean {
  return (
    usePrimaryEnvironmentId() === environmentId &&
    getHostComputerUseBridge()?.shareMentions !== undefined
  );
}

const windowsOf = ({ targets: [first, ...rest] }: HostComputerUseSession) => {
  const window = ({ id, name, title }: typeof first) => ({
    ...(id === undefined ? {} : { id }),
    app: name,
    title,
  });
  return [window(first), ...rest.map(window)] as const;
};

export interface ThreadComputerUseShare {
  readonly key: string;
  readonly windows: ComputerUseShare["windows"];
  /** Set when this desktop app runs the session itself. */
  readonly session: HostComputerUseSession | null;
}

/** The windows shared with this thread, from this desktop app or from the thread's server. */
export function useThreadComputerUseShare(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ThreadComputerUseShare | null {
  const local = useSharesHostWindows(environmentId);
  const localSession = useSyncExternalStore(
    subscribeHostComputerUseSession,
    readHostComputerUseSession,
  );
  const remote = useAtomValue(
    local || threadId === null
      ? NO_SHARE_ATOM
      : computerUseEnvironment.threadShare(
          scopedThreadKey(scopeThreadRef(environmentId, threadId)),
        ),
  );
  if (threadId === null) return null;
  if (local) {
    if (localSession?.threadId !== threadId) return null;
    return {
      key: localSession.id,
      windows: windowsOf(localSession),
      session: localSession,
    };
  }
  return remote && { key: remote.shareId, windows: remote.windows, session: null };
}

/** The apps whose windows this thread has, for list rows. Only the row it changes for re-renders. */
export function useThreadSharedApp(threadRef: ScopedThreadRef | null): string | null {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const local =
    threadRef !== null &&
    threadRef.environmentId === primaryEnvironmentId &&
    getHostComputerUseBridge()?.shareMentions !== undefined;
  const localApp = useSyncExternalStore(subscribeHostComputerUseSession, () =>
    local && session?.threadId === threadRef.threadId ? sharedWindowApps(windowsOf(session)) : null,
  );
  const remote = useAtomValue(
    local || threadRef === null
      ? NO_SHARE_ATOM
      : computerUseEnvironment.threadShare(scopedThreadKey(threadRef)),
  );
  return local ? localApp : remote && sharedWindowApps(remote.windows);
}

/** Threads with a window, by `scopedThreadKey`. The sidebar keeps their rows in view. */
export function useSharedThreadKeys(): ReadonlySet<string> {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localThreadId = useSyncExternalStore(
    subscribeHostComputerUseSession,
    () => session?.threadId ?? null,
  );
  const shared = useAtomValue(computerUseEnvironment.sharedThreadKeysAtom);
  if (primaryEnvironmentId === null || localThreadId === null) return shared;
  const local = scopedThreadKey(scopeThreadRef(primaryEnvironmentId, ThreadId.make(localThreadId)));
  return shared.has(local) ? shared : new Set([...shared, local]);
}

export function useCanStopComputerUseShare(environmentId: EnvironmentId): boolean {
  return useAtomValue(computerUseEnvironment.stopShare.permissionAtom(environmentId));
}
