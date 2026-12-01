import type * as Electron from "electron";

const TRANSPARENT_BACKGROUND = "#00000000";

/** macOS vibrancy and Windows 11 acrylic. Electron offers Linux no system blur. */
function supportsWindowTranslucency(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

/** Creation options for a main window; empty when translucency is off or unsupported. */
export function windowTranslucencyOptions(
  platform: NodeJS.Platform,
  enabled: boolean,
): Partial<Electron.BrowserWindowConstructorOptions> {
  if (!enabled || !supportsWindowTranslucency(platform)) return {};
  return platform === "darwin"
    ? {
        vibrancy: "under-window",
        visualEffectState: "followWindow",
        backgroundColor: TRANSPARENT_BACKGROUND,
      }
    : { backgroundMaterial: "acrylic", backgroundColor: TRANSPARENT_BACKGROUND };
}

/** Turns the system material on or off for a live window, restoring the opaque startup color. */
export function applyWindowTranslucency(
  window: Electron.BrowserWindow,
  platform: NodeJS.Platform,
  enabled: boolean,
  shouldUseDarkColors: boolean,
): void {
  if (window.isDestroyed() || !supportsWindowTranslucency(platform)) return;
  if (platform === "darwin") window.setVibrancy(enabled ? "under-window" : null);
  else window.setBackgroundMaterial(enabled ? "acrylic" : "none");
  window.setBackgroundColor(
    enabled ? TRANSPARENT_BACKGROUND : shouldUseDarkColors ? "#000000" : "#ffffff",
  );
}
