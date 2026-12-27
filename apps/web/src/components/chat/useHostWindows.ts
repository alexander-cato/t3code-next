import type {
  HostComputerUseMentionApp,
  HostComputerUsePermissions,
  HostComputerUseState,
} from "@t3tools/contracts/hostComputerUse";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  getHostComputerUseBridge,
  missingComputerUsePermissions,
} from "../settings/ComputerUseSettings.logic";
import { toastManager } from "../ui/toast";

export type HostWindowSetupStep = "enable" | keyof HostComputerUsePermissions;

const EMPTY_APPS: ReadonlyArray<HostComputerUseMentionApp> = [];

function nextSetupStep(state: HostComputerUseState): HostWindowSetupStep | null {
  if (!state.enabled) return "enable";
  return missingComputerUsePermissions(state)[0] ?? null;
}

/**
 * The Mac's open windows for the `@` menu, read when it opens and when the app regains focus.
 * They stay in this window: only a picked one enters the draft.
 */
export function useHostWindows(menuOpen: boolean): {
  readonly apps: ReadonlyArray<HostComputerUseMentionApp>;
  readonly setupStep: HostWindowSetupStep | null;
  readonly setUp: (step: HostWindowSetupStep) => void;
} {
  const m = useMessages();
  const view = useOwnerWindow();
  const [apps, setApps] = useState(EMPTY_APPS);
  const [setupStep, setSetupStep] = useState<HostWindowSetupStep | null>(null);
  const latestRead = useRef(0);

  const read = async (
    readState: (
      bridge: NonNullable<ReturnType<typeof getHostComputerUseBridge>>,
    ) => Promise<HostComputerUseState>,
  ) => {
    const bridge = getHostComputerUseBridge();
    if (!bridge?.listMentionApps) return;
    const id = ++latestRead.current;
    const state = await readState(bridge);
    const step = state.available ? nextSetupStep(state) : null;
    const next = state.available && step === null ? await bridge.listMentionApps() : EMPTY_APPS;
    if (id !== latestRead.current) return;
    setSetupStep(step);
    setApps(next);
  };
  // The menu still lists files when the Mac's windows cannot be read.
  const refresh = useEffectEvent(() => void read((bridge) => bridge.getState()).catch(() => {}));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the desktop's window list when the menu opens and on focus, since windows and permissions change in other apps
  useEffect(() => {
    if (!menuOpen) return;
    refresh();
    const onFocus = () => refresh();
    view.addEventListener("focus", onFocus);
    return () => {
      view.removeEventListener("focus", onFocus);
      latestRead.current += 1;
      setApps(EMPTY_APPS);
      setSetupStep(null);
    };
  }, [menuOpen, view]);

  const setUp = (step: HostWindowSetupStep) => {
    const done =
      step === "enable"
        ? read((bridge) => bridge.setEnabled(true))
        : getHostComputerUseBridge()?.openPermissions(step);
    done?.catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: m(
          step === "enable"
            ? msg("Couldn't turn on computer use")
            : msg("Couldn't open System Settings"),
        ),
        description: thrownErrorMessage(error, m) ?? undefined,
      });
    });
  };

  return { apps, setupStep, setUp };
}
