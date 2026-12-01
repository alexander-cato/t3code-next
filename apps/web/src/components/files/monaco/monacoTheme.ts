import "culori/css";
import { formatHex8, parse } from "culori/fn";

import type { Monaco } from "./loadMonaco";

const THEME_COLORS = {
  "editor.background": "--background",
  "editor.foreground": "--foreground",
  "editorGutter.background": "--background",
  "editorLineNumber.foreground": "--muted-foreground",
  "editorWidget.background": "--popover",
  "editorWidget.foreground": "--popover-foreground",
  "editorWidget.border": "--border",
  "editorHoverWidget.background": "--popover",
  "editorHoverWidget.border": "--border",
  "editorSuggestWidget.background": "--popover",
  "editorSuggestWidget.border": "--border",
  "input.background": "--background",
  "input.border": "--input",
  focusBorder: "--ring",
} as const;

/** Resolves a theme token to hex; custom properties may hold color-mix() or other functions. */
function resolveColor(probe: HTMLElement, variable: string): string | null {
  probe.style.color = `var(${variable})`;
  const color = parse(getComputedStyle(probe).color);
  return color ? formatHex8(color) : null;
}

/** Matches Monaco to the app theme, including user themes, under one name per appearance. */
export function applyMonacoTheme(monaco: Monaco, appearance: "light" | "dark"): void {
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.append(probe);
  const colors: Record<string, string> = {};
  try {
    for (const [key, variable] of Object.entries(THEME_COLORS)) {
      const color = resolveColor(probe, variable);
      if (color) colors[key] = color;
    }
  } finally {
    probe.remove();
  }
  const name = `t3-${appearance}`;
  monaco.editor.defineTheme(name, {
    base: appearance === "dark" ? "vs-dark" : "vs",
    inherit: true,
    rules: [],
    colors,
  });
  monaco.editor.setTheme(name);
}
