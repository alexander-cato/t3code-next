import { isElectron } from "./env";
import { isMacPlatform, isWindowsPlatform } from "./lib/utils";

/** Desktop draws macOS vibrancy or Windows acrylic behind the window; other hosts cannot. */
export function supportsWindowTranslucency(): boolean {
  return (
    isElectron &&
    typeof navigator !== "undefined" &&
    (isMacPlatform(navigator.platform) || isWindowsPlatform(navigator.platform))
  );
}
