import type {
  HostComputerUseBridge,
  HostComputerUsePreview,
} from "@t3tools/contracts/hostComputerUse";
import { getMessages, useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { BringToFrontIcon, MousePointer2Icon } from "lucide-react";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { computerUseErrorText } from "./ComputerUseSettings.logic";

const PREVIEW_INTERVAL_MS = 1000;

/** The live picture of a session's window. Each frame is recorded, so mount it only while it is shown. */
export function HostWindowPreview({
  bridge,
  sessionId,
  windowId,
  compact = false,
  onFailed,
}: {
  bridge: HostComputerUseBridge;
  sessionId: string;
  /** Undefined only from an older desktop app, whose session has one window. */
  windowId: string | undefined;
  compact?: boolean;
  onFailed?: () => void;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const [preview, setPreview] = useState<HostComputerUsePreview | null>(null);
  const [raising, setRaising] = useState(false);
  const bringForward = async () => {
    setRaising(true);
    try {
      await bridge.act({ sessionId, windowId, action: { kind: "focus" } });
    } catch (cause) {
      toastManager.add({ type: "error", title: computerUseErrorText(cause, await getMessages()) });
    }
    setRaising(false);
  };
  const [error, setError] = useState<string | null>(null);
  // Closing the window ends the session from outside this page, so a failed read checks it again.
  const failed = useEffectEvent(() => onFailed?.());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the desktop's window capture about once a second while the page is visible; the next read waits for the last
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (view.document.visibilityState === "visible") {
        try {
          const next = await bridge.preview(sessionId, windowId);
          if (cancelled) return;
          setPreview(next);
          setError(null);
        } catch (cause) {
          const m = await getMessages();
          if (cancelled) return;
          setPreview(null);
          setError(computerUseErrorText(cause, m));
          failed();
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), PREVIEW_INTERVAL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bridge, sessionId, windowId, view]);

  return (
    <div className="px-3 py-3 sm:px-4">
      {preview ? (
        <div className="flex justify-center overflow-hidden rounded-md border border-border/60 bg-muted/30">
          <div className="relative min-w-0">
            <img
              src={preview.dataUrl}
              width={preview.width}
              height={preview.height}
              alt={gt`Live view of the controlled window`}
              className={
                compact
                  ? "block h-auto max-h-[min(36dvh,24rem)] w-auto max-w-full"
                  : "block h-auto max-h-[28rem] w-auto max-w-full"
              }
            />
            {preview.pointer ? (
              <MousePointer2Icon
                aria-hidden
                className="pointer-events-none absolute -mt-0.5 -ml-0.5 size-5 fill-primary text-primary-foreground drop-shadow"
                style={{ left: `${preview.pointer.x * 100}%`, top: `${preview.pointer.y * 100}%` }}
              />
            ) : null}
          </div>
        </div>
      ) : (
        <div className="flex aspect-video max-h-[36dvh] w-full items-center justify-center rounded-md border border-dashed border-border/60 text-xs text-muted-foreground">
          {error ?? gt`Loading live view…`}
        </div>
      )}
      {preview && !preview.inFront && bridge.shareMentions ? (
        <div className="mt-2 flex justify-end">
          <Button
            variant="outline"
            size="xs"
            disabled={raising}
            onClick={() => void bringForward()}
          >
            <BringToFrontIcon />
            {gt`Bring to front`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
