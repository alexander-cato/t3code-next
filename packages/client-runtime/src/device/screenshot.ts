// @effect-diagnostics globalFetch:off - This browser transport runs without an Effect runtime, like the live stream.
// @effect-diagnostics globalTimers:off - React Native lacks AbortSignal.timeout in its fetch runtime.
import { msg } from "gt-i18n";
import * as Base64 from "effect/encoding/Base64";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";
import { extractPng } from "@t3tools/shared/png";
import { withDeviceHubQuery } from "./hubAccess.ts";
import type { DeviceStreamTarget } from "./stream.ts";

export class DeviceScreenshotError extends Schema.TaggedError<DeviceScreenshotError>()(
  "DeviceScreenshotError",
  { status: Schema.Number },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("Screenshot capture failed ({status}). Try again.", { status: String(this.status) }),
    ];
  }
}

async function captureDeviceScreenshotBytes(
  target: DeviceStreamTarget,
  signal: AbortSignal,
  fetchScreenshot: typeof globalThis.fetch = fetch,
) {
  const vendor = target.platform === "ios" ? "serve-sim" : "serve-emu";
  const url = withDeviceHubQuery(
    `${target.access.httpBase}/vendor/${vendor}/api/screenshot?device=${encodeURIComponent(target.deviceId)}`,
    target.access,
  );
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 20_000);
  try {
    const response = await fetchScreenshot(url, {
      method: "POST",
      credentials: target.access.credentials ? "include" : "omit",
      signal: controller.signal,
    });
    if (!response.ok) throw new DeviceScreenshotError({ status: response.status });
    const png = extractPng(new Uint8Array(await response.arrayBuffer()));
    if (!png) throw new Error("The device returned an incomplete screenshot. Try again.");
    return png;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

export async function captureDeviceScreenshot(target: DeviceStreamTarget, signal: AbortSignal) {
  return new Blob([await captureDeviceScreenshotBytes(target, signal)], { type: "image/png" });
}

export async function captureDeviceScreenshotDataUrl(
  target: DeviceStreamTarget,
  signal: AbortSignal,
  fetchScreenshot: typeof globalThis.fetch,
) {
  const png = await captureDeviceScreenshotBytes(target, signal, fetchScreenshot);
  return `data:image/png;base64,${Base64.encode(png)}`;
}
