import {
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
} from "@t3tools/shared/themePalettes";

export const THEME_PLUGIN_MAX_BYTES = 32_768;
export const THEME_PLUGIN_ID_PREFIX = "plugin:";
const STORAGE_PREFIX = "t3code:theme-plugin:v1:";
const COLOR_ROLES: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
type Palette = Readonly<Partial<Record<ThemeColorRole, string>>>;

type ThemePlugin = Readonly<{
  version: 1;
  kind: "theme";
  id: string;
  name: string;
  description: string;
  appearance: ThemeAppearance;
  colors: Palette;
  variants?: Readonly<Partial<Record<ThemeAppearance, Palette>>>;
}>;

type InstalledThemePlugin = Readonly<{ manifest: ThemePlugin; enabled: boolean }>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPalette(value: unknown): value is Palette {
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([role, color]) =>
        COLOR_ROLES.has(role) && typeof color === "string" && /^#[a-f0-9]{6}$/i.test(color),
    )
  );
}

function readThemePlugin(value: unknown): ThemePlugin | null {
  if (!isObject(value)) return null;
  const { version, kind, id, name, description, appearance, colors, variants } = value;
  if (
    Object.keys(value).some(
      (key) =>
        ![
          "version",
          "kind",
          "id",
          "name",
          "description",
          "appearance",
          "colors",
          "variants",
        ].includes(key),
    ) ||
    version !== 1 ||
    kind !== "theme" ||
    typeof id !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id) ||
    typeof name !== "string" ||
    name.trim().length === 0 ||
    name.length > 48 ||
    typeof description !== "string" ||
    description.length > 160 ||
    (appearance !== "light" && appearance !== "dark") ||
    !isPalette(colors)
  ) {
    return null;
  }

  const opposite = appearance === "light" ? "dark" : "light";
  if (variants !== undefined) {
    if (
      !isObject(variants) ||
      Object.keys(variants).some((key) => key !== opposite) ||
      !isPalette(variants[opposite])
    ) {
      return null;
    }
    return {
      version,
      kind,
      id,
      name: name.trim(),
      description: description.trim(),
      appearance,
      colors,
      variants: { [opposite]: variants[opposite] },
    };
  }
  return {
    version,
    kind,
    id,
    name: name.trim(),
    description: description.trim(),
    appearance,
    colors,
  };
}

export function parseThemePluginFile(text: string): ThemePlugin | null {
  if (text.length > THEME_PLUGIN_MAX_BYTES) return null;
  try {
    return readThemePlugin(JSON.parse(text));
  } catch {
    return null;
  }
}

export function readThemePluginIndex(value: unknown): readonly ThemePlugin[] {
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.plugins)) return [];
  const plugins = new Map<string, ThemePlugin>();
  for (const item of value.plugins) {
    const plugin = readThemePlugin(item);
    if (plugin && !plugins.has(plugin.id)) plugins.set(plugin.id, plugin);
  }
  return [...plugins.values()];
}

const EMPTY: readonly InstalledThemePlugin[] = [];
let snapshot: readonly InstalledThemePlugin[] | undefined;
const listeners = new Set<() => void>();

function readInstalled(storage: Storage, key: string): InstalledThemePlugin | null {
  const raw = storage.getItem(key);
  if (!raw || raw.length > THEME_PLUGIN_MAX_BYTES) return null;
  try {
    const entry: unknown = JSON.parse(raw);
    if (!isObject(entry) || typeof entry.enabled !== "boolean") return null;
    const manifest = readThemePlugin(entry.manifest);
    return manifest && key === STORAGE_PREFIX + manifest.id
      ? { manifest, enabled: entry.enabled }
      : null;
  } catch {
    return null;
  }
}

export function getInstalledThemePlugins(): readonly InstalledThemePlugin[] {
  if (snapshot) return snapshot;
  if (typeof window === "undefined") return EMPTY;
  try {
    const storage = window.localStorage;
    const installed: InstalledThemePlugin[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(STORAGE_PREFIX)) continue;
      const plugin = readInstalled(storage, key);
      if (plugin) installed.push(plugin);
    }
    return (snapshot = installed);
  } catch {
    return (snapshot = EMPTY);
  }
}

function notify() {
  snapshot = undefined;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(STORAGE_PREFIX)) notify();
}

export function subscribeToThemePlugins(listener: () => void) {
  if (typeof window === "undefined") return () => {};
  if (listeners.size === 0) {
    snapshot = undefined;
    window.addEventListener("storage", onStorage);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function installThemePlugin(manifest: ThemePlugin): boolean {
  const storage = window.localStorage;
  const key = STORAGE_PREFIX + manifest.id;
  if (readInstalled(storage, key)) return false;
  storage.setItem(key, JSON.stringify({ manifest, enabled: true }));
  notify();
  return true;
}

export function setThemePluginEnabled(id: string, enabled: boolean) {
  const storage = window.localStorage;
  const key = STORAGE_PREFIX + id;
  const existing = readInstalled(storage, key);
  if (!existing || existing.enabled === enabled) return;
  storage.setItem(key, JSON.stringify({ manifest: existing.manifest, enabled }));
  notify();
}

export function removeThemePlugin(id: string) {
  window.localStorage.removeItem(STORAGE_PREFIX + id);
  notify();
}
