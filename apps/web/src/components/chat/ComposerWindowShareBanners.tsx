import { useAtomValue } from "@effect/atom-react";
import {
  separateWindows,
  sharedWindowApps,
  sharedWindowLabel,
} from "@t3tools/client-runtime/state/computer-use";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AppWindowIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  EyeIcon,
  EyeOffIcon,
  OctagonXIcon,
} from "lucide-react";
import { part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { type ComposerThreadTarget, composerTargetKey } from "../../composerDraftStore";
import {
  computerUseEnvironment,
  useCanStopComputerUseShare,
  useThreadComputerUseShare,
} from "../../state/computerUse";
import { useAtomCommand } from "../../state/use-atom-command";
import { HostWindowPreview } from "../settings/HostWindowPreview";
import { getHostComputerUseBridge } from "../settings/ComputerUseSettings.logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  dismissWindowShareNotice,
  type WindowShareNotice,
  windowShareNoticeCopy,
  windowShareNoticesAtom,
} from "./composerWindowShare";

export const SHARED_WINDOW_BANNER_ID = "shared-window";

/** The windows this thread's agent can use, for as long as it can. Null while nothing is shared. */
export function useSharedWindowBanner(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const m = useMessages();
  const share = useThreadComputerUseShare(environmentId, threadId);
  const canStop = useCanStopComputerUseShare(environmentId);
  const stopRemote = useAtomCommand(computerUseEnvironment.stopShare, { reportFailure: false });
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [viewingKey, setViewingKey] = useState<string | null>(null);
  const [listedKey, setListedKey] = useState<string | null>(null);
  if (share === null || threadId === null) return null;

  const { session } = share;
  const bridge = getHostComputerUseBridge();
  const separate = separateWindows(share.windows);
  const [first] = share.windows;
  const soleKey = first.id ?? share.key;
  const stoppable = session !== null || canStop;
  const stopping = stoppingKey === share.key;
  const stop = async (windowId?: string) => {
    setStoppingKey(windowId ?? share.key);
    let failure: unknown = null;
    if (session !== null) {
      const stopped =
        windowId !== undefined && bridge?.stopWindow
          ? bridge.stopWindow({ sessionId: session.id, windowId })
          : bridge?.stop();
      await stopped?.catch((error: unknown) => {
        failure = error;
      });
    } else {
      const result = await stopRemote({
        environmentId,
        input: { threadId, ...(windowId === undefined ? {} : { windowId }) },
      });
      if (result._tag === "Failure") failure = squashAtomCommandFailure(result);
    }
    setStoppingKey(null);
    if (failure === null) return;
    toastManager.add({
      type: "error",
      title: gt`Couldn't stop sharing the window`,
      description:
        session === null
          ? (thrownErrorMessage(failure, m) ?? undefined)
          : gt`Press Command-Shift-Escape to stop it from any app.`,
    });
  };
  const viewButton = (key: string, name?: string) => {
    const viewing = viewingKey === key;
    return (
      <Button
        size="xs"
        variant="ghost"
        aria-expanded={viewing}
        aria-label={
          name === undefined
            ? undefined
            : viewing
              ? gt`Hide ${{ window: name }}`
              : gt`View ${{ window: name }}`
        }
        onClick={() => setViewingKey(viewing ? null : key)}
      >
        {viewing ? <EyeOffIcon /> : <EyeIcon />}
        {viewing
          ? gt({ context: "hide the live picture of a shared window" })`Hide`
          : gt({ context: "show the live picture of a shared window" })`View`}
      </Button>
    );
  };
  if (separate.length > 0) {
    const listed = listedKey === share.key;
    const count = separate.length;
    return {
      id: SHARED_WINDOW_BANNER_ID,
      variant: "info",
      icon: <AppWindowIcon />,
      title: gt`Sharing ${{ app: sharedWindowApps(separate) }}`,
      description: gt`${plural({ count }, { one: part`${{ count }} window`, other: part`${{ count }} windows` })}`,
      actions: (
        <>
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={listed}
            onClick={() => setListedKey(listed ? null : share.key)}
          >
            {listed ? <ChevronUpIcon /> : <ChevronDownIcon />}
            {gt({ context: "expand the list of shared Mac windows" })`Windows`}
          </Button>
          {stoppable ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={stopping}
              aria-label={gt`Stop sharing all windows`}
              onClick={() => void stop()}
            >
              {stopping ? <Spinner size="xs" /> : <OctagonXIcon />}
              {gt({ context: "stop sharing every shared window" })`Stop all`}
            </Button>
          ) : null}
        </>
      ),
      ...(listed
        ? {
            children: (
              <ul className="max-h-[50dvh] overflow-y-auto">
                {separate.map((window) => {
                  const label = sharedWindowLabel(window);
                  return (
                    <li key={window.id}>
                      <div className="flex min-h-7 items-center gap-1 ps-7 pe-1">
                        <Tooltip>
                          <TooltipTrigger render={<span className="min-w-0 flex-1 truncate" />}>
                            {label}
                          </TooltipTrigger>
                          <TooltipPopup>{label}</TooltipPopup>
                        </Tooltip>
                        {session !== null ? viewButton(window.id, label) : null}
                        {stoppable ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={stopping || stoppingKey === window.id}
                            aria-label={gt`Stop sharing ${{ app: label }}`}
                            onClick={() => void stop(window.id)}
                          >
                            {stoppingKey === window.id ? <Spinner size="xs" /> : <OctagonXIcon />}
                            {gt({ context: "stop the computer use session" })`Stop`}
                          </Button>
                        ) : null}
                      </div>
                      {session !== null && bridge && viewingKey === window.id ? (
                        <HostWindowPreview
                          bridge={bridge}
                          sessionId={session.id}
                          windowId={window.id}
                          compact
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ),
          }
        : {}),
    };
  }
  return {
    id: SHARED_WINDOW_BANNER_ID,
    variant: "info",
    icon: <AppWindowIcon />,
    title: gt`Sharing ${{ app: first.app }}`,
    description: share.windows.map(({ title }) => title).join(", "),
    actions: (
      <>
        {session !== null ? viewButton(soleKey) : null}
        {stoppable ? (
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={stopping}
            aria-label={gt`Stop sharing ${{ app: first.app }}`}
            onClick={() => void stop()}
          >
            {stopping ? <Spinner size="xs" /> : <OctagonXIcon />}
            {gt({ context: "stop the computer use session" })`Stop`}
          </Button>
        ) : null}
      </>
    ),
    ...(session !== null && viewingKey === soleKey && bridge
      ? {
          children: (
            <HostWindowPreview
              key={soleKey}
              bridge={bridge}
              sessionId={session.id}
              windowId={first.id}
              compact
            />
          ),
        }
      : {}),
  };
}

/** Why a message that mentions a window has not gone, while it is still the message in the composer. */
export function useWindowShareNoticeBanner(input: {
  readonly target: ComposerThreadTarget;
  readonly prompt: string;
  readonly onShareAndSend: (notice: WindowShareNotice) => void;
  readonly onShareOthersAndSend: (notice: WindowShareNotice) => void;
  readonly onSendWithoutSharing: (notice: WindowShareNotice) => void;
  readonly onChooseWindow: (notice: WindowShareNotice) => void;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const m = useMessages();
  const notice = useAtomValue(windowShareNoticesAtom)[composerTargetKey(input.target)];
  if (notice === undefined || notice.prompt !== input.prompt) return null;
  const { title, description, next } = windowShareNoticeCopy(notice, m);
  return {
    id: "window-share-notice",
    variant: "warning",
    icon: <AppWindowIcon />,
    title,
    description,
    actions: (
      <>
        {notice.hasOthers ? (
          <Button size="xs" variant="outline" onClick={() => input.onShareOthersAndSend(notice)}>
            {gt`Share the rest and send`}
          </Button>
        ) : null}
        {next === "ask-again" ? (
          <Button size="xs" variant="outline" onClick={() => input.onShareAndSend(notice)}>
            {gt`Share and send`}
          </Button>
        ) : next === "choose" ? (
          <Button
            size="xs"
            variant={notice.hasOthers ? "ghost" : "outline"}
            onClick={() => input.onChooseWindow(notice)}
          >
            {gt`Choose a window`}
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" onClick={() => input.onSendWithoutSharing(notice)}>
          {gt`Send without sharing`}
        </Button>
      </>
    ),
    dismissLabel: gt`Dismiss`,
    onDismiss: () => dismissWindowShareNotice(input.target),
  };
}
