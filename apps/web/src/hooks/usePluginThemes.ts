import { useSyncExternalStore } from "react";

import { getEnabledPluginThemes, type ThemeDefinition } from "../themePalette";
import { subscribeToThemePlugins } from "../themePlugins";

const EMPTY: readonly ThemeDefinition[] = [];

export function usePluginThemes() {
  return useSyncExternalStore(subscribeToThemePlugins, getEnabledPluginThemes, () => EMPTY);
}
