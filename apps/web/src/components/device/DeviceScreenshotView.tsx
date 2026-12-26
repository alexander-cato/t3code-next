import {
  captureDeviceScreenshotDataUrl,
  DeviceScreenshotError,
} from "@t3tools/client-runtime/device/screenshot";
import type { DeviceSummary } from "@t3tools/contracts/device";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { desktopConnectTlsFetch } from "~/environments/desktopConnectTls";
import { refreshDeviceHubAccess, useDeviceHubAccess } from "~/state/device";

const isDeviceScreenshotError = Schema.is(DeviceScreenshotError);

export function DeviceScreenshotView({
  environmentId,
  device,
  hostLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly device: DeviceSummary;
  readonly hostLabel?: string | undefined;
}) {
  const gt = useGT();
  const access = useDeviceHubAccess(environmentId, device.hostId);
  const [image, setImage] = useState<string>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const capture = async () => {
    if (!access || pending) return;
    setPending(true);
    setFailed(false);
    try {
      setImage(
        await captureDeviceScreenshotDataUrl(
          { access, deviceId: device.id, platform: device.platform },
          new AbortController().signal,
          desktopConnectTlsFetch,
        ),
      );
    } catch (error) {
      if (isDeviceScreenshotError(error) && error.status === 401)
        refreshDeviceHubAccess(environmentId);
      setFailed(true);
    }
    setPending(false);
  };

  return (
    <div className="flex size-full min-h-0 flex-col items-center gap-3 overflow-auto scrollbar-gutter-both p-4 text-center">
      <div>
        <p className="text-sm font-medium">{device.name}</p>
        <p className="text-xs text-muted-foreground">
          {[hostLabel, device.version].filter(Boolean).join(" · ")}
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={!access || pending}
        onClick={() => void capture()}
      >
        {pending ? <T>Capturing screenshot…</T> : <T>Capture screenshot</T>}
      </Button>
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Screenshot unavailable. Check that the device is connected and unlocked.</T>
        </p>
      ) : null}
      {image ? (
        <img
          src={image}
          alt={gt`Screenshot of ${{ name: device.name }}`}
          className="min-h-0 w-full flex-1 object-contain"
        />
      ) : null}
    </div>
  );
}
