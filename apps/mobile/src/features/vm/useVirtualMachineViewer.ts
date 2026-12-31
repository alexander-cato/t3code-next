import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  isLumeRefusedError,
  LUME_REFUSED_MESSAGE,
} from "@t3tools/client-runtime/state/virtual-machines-copy";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VirtualMachineViewer } from "@t3tools/contracts/virtualMachine";
import * as Cause from "effect/Cause";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";

/** Holds the viewer lease for one VM: opens it for the thread, expires it, and reopens on request. */
export function useVirtualMachineViewer(
  {
    environmentId,
    threadId,
    name,
  }: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly name: string;
  },
  device: {
    readonly open: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly name: string; readonly threadId: ThreadId };
    }) => Promise<
      AtomCommandResult<Pick<VirtualMachineViewer, "viewerPath" | "expiresInMs">, unknown>
    >;
    /** Calls back when the app returns to the foreground. */
    readonly onResume: (listener: () => void) => () => void;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { onResume } = device;
  const [attempt, setAttempt] = useState(0);
  const [viewer, setViewer] = useState<{ viewerPath: string; expiresAt: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestViewer = useEffectEvent(
    (
      target: {
        environmentId: EnvironmentId;
        threadId: ThreadId;
        name: string;
        /** A reconnect is a new attempt for the same VM. */
        attempt: number;
      },
      isCurrent: () => boolean,
    ) => {
      setViewer(null);
      setError(null);
      void device
        .open({
          environmentId: target.environmentId,
          input: { name: target.name, threadId: target.threadId },
        })
        .then((result) => {
          if (!isCurrent()) return;
          if (result._tag === "Failure") {
            const failure = Cause.squash(result.cause);
            setError(isLumeRefusedError(failure) ? m(LUME_REFUSED_MESSAGE) : String(failure));
          } else
            setViewer({
              viewerPath: result.value.viewerPath,
              expiresAt: Date.now() + result.value.expiresInMs,
            });
        });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the VM on the environment server and holds its viewer lease while shown
  useEffect(() => {
    let current = true;
    // oxlint-disable-next-line react/set-state-in-effect -- Each attempt clears the previous lease before its RPC starts.
    requestViewer({ environmentId, threadId, name, attempt }, () => current);
    return () => {
      current = false;
    };
  }, [attempt, environmentId, threadId, name]);
  const expireViewer = useEffectEvent(() => {
    setViewer(null);
    setError(gt`The VM view expired. Reconnect to continue.`);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expires the guest lease on its timer or when the native app resumes
  useEffect(() => {
    if (!viewer) return;
    const timeout = setTimeout(() => expireViewer(), Math.max(0, viewer.expiresAt - Date.now()));
    // Native timers can pause while the app is in the background.
    const unsubscribe = onResume(() => {
      if (viewer.expiresAt <= Date.now()) expireViewer();
    });
    return () => {
      clearTimeout(timeout);
      unsubscribe();
    };
  }, [viewer, onResume]);

  return { viewer, error, setError, reconnect: () => setAttempt((value) => value + 1) };
}
