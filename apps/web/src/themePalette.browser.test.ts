import { converter } from "culori/fn";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { getStandardPaintedThemeColors } from "./themePalette";

const toRgb = converter("rgb");

function paintedChannels(variable: string, canvas: readonly number[] = [0, 0, 0]): number[] {
  const probe = document.createElement("div");
  probe.style.backgroundColor = `var(${variable})`;
  document.body.append(probe);
  try {
    const color = toRgb(getComputedStyle(probe).backgroundColor)!;
    const alpha = color.alpha ?? 1;
    return [color.r, color.g, color.b].map(
      (channel, index) => (channel * alpha + (canvas[index]! / 255) * (1 - alpha)) * 255,
    );
  } finally {
    probe.remove();
  }
}

describe("standard painted theme colors", () => {
  it("match the chip surfaces index.css paints", () => {
    const root = document.documentElement;
    try {
      for (const appearance of ["light", "dark"] as const) {
        root.classList.toggle("dark", appearance === "dark");
        const colors = getStandardPaintedThemeColors(appearance);
        const canvas = paintedChannels("--background");
        for (const [variable, role] of [
          ["--background", "canvas"],
          ["--card", "surface"],
          ["--surface-raised", "surfaceRaised"],
          ["--message-surface", "messageSurface"],
        ] as const) {
          const expected = toRgb(colors[role])!;
          const painted = paintedChannels(variable, canvas);
          [expected.r, expected.g, expected.b].forEach((channel, index) => {
            expect(Math.abs(channel * 255 - painted[index]!), `${appearance} ${role}`).toBeLessThan(
              1.5,
            );
          });
        }
      }
    } finally {
      root.classList.remove("dark");
    }
  });
});

it("paints one native material tint behind the sidebar and nested workspace panes", () => {
  const root = document.documentElement;
  const body = document.body;
  const previousRootStyle = root.style.cssText;
  const previousBodyStyle = body.style.cssText;
  const previousSetting = root.dataset.windowTranslucency;
  const previousTheme = root.dataset.themeId;
  const sidebar = document.createElement("div");
  sidebar.dataset.slot = "sidebar-inner";
  sidebar.className = "bg-sidebar";
  const content = document.createElement("main");
  content.className = "bg-background";
  content.dataset.slot = "sidebar-inset";
  const pane = document.createElement("section");
  pane.className = "bg-workspace";
  const header = document.createElement("header");
  header.dataset.chatHeader = "";
  header.className = "bg-workspace";
  const control = document.createElement("button");
  control.className = "bg-background";
  pane.append(control);
  content.append(header, pane);
  body.append(sidebar, content);
  const alpha = (element: HTMLElement) =>
    toRgb(getComputedStyle(element).backgroundColor)!.alpha ?? 1;
  try {
    // Theme boot and browser chrome sync paint inline colors on both ancestors.
    root.style.backgroundColor = "white";
    body.style.backgroundColor = "white";
    root.dataset.themeId = "test";
    root.style.setProperty("--app-theme-canvas", "white");
    root.style.setProperty("--app-theme-sidebar", "gray");
    root.style.setProperty("--app-theme-toolbar", "navy");
    root.dataset.windowTranslucency = "true";
    for (const [opacity, tint] of [
      [40, 0],
      [70, 0.5],
      [100, 1],
    ]) {
      root.style.setProperty("--glass-opacity", `${opacity}%`);
      expect([alpha(root), alpha(body), alpha(sidebar), alpha(content)]).toEqual([
        0,
        0,
        tint,
        tint,
      ]);
      expect([alpha(header), alpha(pane), alpha(control)]).toEqual([0, 0, 1]);
    }
    root.dataset.windowTranslucency = "false";
    expect(getComputedStyle(header).backgroundColor).toBe("rgb(0, 0, 128)");
    expect([root, body, sidebar, content, pane].map(alpha)).toEqual([1, 1, 1, 1, 1]);
  } finally {
    if (previousTheme === undefined) delete root.dataset.themeId;
    else root.dataset.themeId = previousTheme;
    root.style.cssText = previousRootStyle;
    body.style.cssText = previousBodyStyle;
    if (previousSetting === undefined) delete root.dataset.windowTranslucency;
    else root.dataset.windowTranslucency = previousSetting;
    sidebar.remove();
    content.remove();
  }
});
