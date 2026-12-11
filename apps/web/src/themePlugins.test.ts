import { expect, it, vi } from "vite-plus/test";

import { getThemeDefinition } from "./themePalette";
import pluginIndex from "./themePluginIndex.json";
import {
  installThemePlugin,
  parseThemePluginFile,
  readThemePluginIndex,
  removeThemePlugin,
  setThemePluginEnabled,
  subscribeToThemePlugins,
} from "./themePlugins";

const manifest = {
  version: 1,
  kind: "theme",
  id: "grove",
  name: "Plugin Grove",
  description: "A palette.",
  appearance: "light",
  colors: { canvas: "#edecde" },
  variants: { dark: { canvas: "#151923" } },
};

it("loads the bundled index and rejects plugin fields and colors outside the palette format", () => {
  expect(readThemePluginIndex(pluginIndex)).toHaveLength(pluginIndex.plugins.length);
  expect(
    readThemePluginIndex({
      version: 1,
      plugins: [manifest, { ...manifest, name: "Duplicate" }, { ...manifest, id: "bad", css: "*" }],
    }),
  ).toEqual([manifest]);

  for (const change of [
    { kind: "panel" },
    { entrypoint: "index.js" },
    { colors: { canvas: "var(--color-background)" } },
    { variants: { dark: { canvas: "url(https://example.com/image)" } } },
  ]) {
    expect(parseThemePluginFile(JSON.stringify({ ...manifest, ...change }))).toBeNull();
  }
});

it("keeps plugin installs independent of existing palettes and makes disabled themes unavailable", () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      get length() {
        return stored.size;
      },
      key: (index: number) => [...stored.keys()][index] ?? null,
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const stop = subscribeToThemePlugins(() => {});
  try {
    const plugin = parseThemePluginFile(JSON.stringify(manifest))!;
    expect(installThemePlugin(plugin)).toBe(true);
    expect(installThemePlugin({ ...plugin, name: "Duplicate" })).toBe(false);
    expect(getThemeDefinition("grove")?.label).not.toBe(plugin.name);
    expect(getThemeDefinition("plugin:grove")?.label).toBe(plugin.name);
    setThemePluginEnabled(plugin.id, false);
    expect(getThemeDefinition("plugin:grove")).toBeNull();
    setThemePluginEnabled(plugin.id, true);
    expect(getThemeDefinition("plugin:grove")?.label).toBe(plugin.name);
    removeThemePlugin(plugin.id);
    expect(getThemeDefinition("plugin:grove")).toBeNull();
    expect(getThemeDefinition("grove")).not.toBeNull();
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
