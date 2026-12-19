import { parseThemeColor } from "@t3tools/shared/themeColors";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../test/render";
import { terminalThemeFromApp } from "./components/ThreadTerminalDrawer";
import { ComposerBanner } from "./components/chat/ComposerBanner";
import { ComposerSurface, composerMainSurfaceClassName } from "./components/chat/ComposerSurface";

it("keeps the composer context strip transparent and floating glass backed under window translucency", () => {
  const root = document.documentElement;
  const previousRootStyle = root.style.cssText;
  const previousSetting = root.dataset.windowTranslucency;
  const previousTheme = root.dataset.themeId;
  const previousDark = root.classList.contains("dark");

  const canvas = document.createElement("div");
  const strip = document.createElement("div");
  strip.dataset.slot = "composer-context-strip";
  strip.className = "surface-glass";
  const floatingGlass = document.createElement("button");
  floatingGlass.className = "surface-glass";
  canvas.append(strip, floatingGlass);
  document.body.append(canvas);

  const alpha = (element: HTMLElement) =>
    parseThemeColor(getComputedStyle(element).backgroundColor)!.alpha;

  try {
    root.dataset.windowTranslucency = "true";
    for (const appearance of ["light", "dark"] as const) {
      root.classList.toggle("dark", appearance === "dark");
      for (const themeId of [undefined, "test"]) {
        if (themeId === undefined) {
          delete root.dataset.themeId;
          root.style.removeProperty("--app-theme-canvas");
        } else {
          root.dataset.themeId = themeId;
          root.style.setProperty(
            "--app-theme-canvas",
            appearance === "dark" ? "#1a1826" : "#f7f5f2",
          );
        }
        for (const opacity of [40, 70, 100]) {
          root.style.setProperty("--glass-opacity", `${opacity}%`);
          expect(alpha(strip), `${appearance} ${themeId ?? "default"} ${opacity}% strip`).toBe(0);
          expect(getComputedStyle(strip).backdropFilter).toBe("none");
          expect(
            alpha(floatingGlass),
            `${appearance} ${themeId ?? "default"} ${opacity}% floating`,
          ).toBe(1);
          expect(getComputedStyle(floatingGlass).backdropFilter).toBe("none");
        }
      }
    }

    root.dataset.windowTranslucency = "false";
    delete root.dataset.themeId;
    root.style.removeProperty("--app-theme-canvas");
    root.classList.remove("dark");
    root.style.setProperty("--glass-opacity", "80%");
    expect(alpha(strip)).toBeCloseTo(0.8, 2);
    expect(getComputedStyle(strip).backdropFilter).toContain("blur(");
    expect(alpha(floatingGlass)).toBeCloseTo(0.8, 2);
  } finally {
    root.classList.toggle("dark", previousDark);
    if (previousTheme === undefined) delete root.dataset.themeId;
    else root.dataset.themeId = previousTheme;
    root.style.cssText = previousRootStyle;
    if (previousSetting === undefined) delete root.dataset.windowTranslucency;
    else root.dataset.windowTranslucency = previousSetting;
    canvas.remove();
  }
});

it("uses the workspace theme for the drawer, panel, and portaled font preview under window translucency", () => {
  const root = document.documentElement;
  const previousRootStyle = root.style.cssText;
  const previousSetting = root.dataset.windowTranslucency;
  const previousTheme = root.dataset.themeId;
  const previousDark = root.classList.contains("dark");

  const inset = document.createElement("main");
  inset.dataset.slot = "sidebar-inset";
  const drawer = document.createElement("aside");
  drawer.dataset.threadTerminalDrawer = "";
  const terminalMount = document.createElement("div");
  terminalMount.className = "bg-(--terminal-background)";
  drawer.append(terminalMount);
  const onboarding = document.createElement("aside");
  onboarding.dataset.threadTerminalDrawer = "";
  inset.append(drawer, onboarding);
  const modal = document.createElement("div");
  modal.dataset.appModal = "";
  modal.className = "bg-background";
  const preview = document.createElement("div");
  preview.dataset.terminalFontPreview = "";
  const authMount = document.createElement("div");
  modal.append(preview, authMount);
  const sheet = document.createElement("div");
  sheet.dataset.previewPanelMode = "sheet";
  sheet.className = "bg-workspace";
  document.body.append(inset, modal, sheet);

  const alpha = (element: HTMLElement) =>
    parseThemeColor(getComputedStyle(element).backgroundColor)!.alpha;

  try {
    root.dataset.windowTranslucency = "true";
    root.dataset.themeId = "test";
    root.style.setProperty("--app-theme-canvas", "rgb(20, 24, 32)");
    root.style.setProperty("--app-theme-terminal-background", "rgb(240, 240, 240)");
    root.style.setProperty("--app-theme-terminal-foreground", "rgb(20, 20, 20)");
    root.style.setProperty("--app-theme-terminal-cursor", "rgb(40, 40, 40)");
    root.style.setProperty("--contrast-foreground", "rgb(230, 232, 235)");
    root.classList.add("dark");

    const translucentTheme = {
      transparentBackground: true,
      background: { r: 20, g: 24, b: 32 },
      foreground: { r: 230, g: 232, b: 235 },
      cursor: { r: 230, g: 232, b: 235 },
    };
    for (const owner of ["drawer", "right-panel"]) {
      drawer.dataset.terminalOwner = owner;
      expect(alpha(terminalMount)).toBe(0);
      expect(terminalThemeFromApp(terminalMount)).toMatchObject(translucentTheme);
    }
    sheet.append(drawer);
    expect(alpha(sheet)).toBe(1);
    expect(alpha(terminalMount)).toBe(0);
    expect(terminalThemeFromApp(terminalMount)).toMatchObject(translucentTheme);
    expect(terminalThemeFromApp(preview)).toMatchObject(translucentTheme);
    expect(alpha(modal)).toBe(1);

    const opaqueTheme = {
      background: { r: 240, g: 240, b: 240 },
      foreground: { r: 20, g: 20, b: 20 },
      cursor: { r: 40, g: 40, b: 40 },
    };
    for (const mount of [onboarding, authMount]) {
      const theme = terminalThemeFromApp(mount);
      expect(theme.transparentBackground).toBeUndefined();
      expect(theme).toMatchObject(opaqueTheme);
    }
    root.dataset.windowTranslucency = "false";
    expect(alpha(terminalMount)).toBe(1);
    for (const mount of [terminalMount, preview]) {
      const theme = terminalThemeFromApp(mount);
      expect(theme.transparentBackground).toBeUndefined();
      expect(theme).toMatchObject(opaqueTheme);
    }
  } finally {
    root.classList.toggle("dark", previousDark);
    if (previousTheme === undefined) delete root.dataset.themeId;
    else root.dataset.themeId = previousTheme;
    root.style.cssText = previousRootStyle;
    if (previousSetting === undefined) delete root.dataset.windowTranslucency;
    else root.dataset.windowTranslucency = previousSetting;
    inset.remove();
    modal.remove();
    sheet.remove();
  }
});

it("backs the pending question and reply together in a translucent window", async () => {
  const root = document.documentElement;
  const previousSetting = root.dataset.windowTranslucency;
  const previousOpacity = root.style.getPropertyValue("--glass-opacity");
  const wasDark = root.classList.contains("dark");
  const composer = (hasQuestion: boolean) => (
    <ComposerSurface.Shell contextRow>
      <ComposerSurface.Host data-testid="host">
        <form data-chat-composer-form="true">
          {hasQuestion && (
            <ComposerBanner.Root
              variant="info"
              data-chat-composer-top-drawer="true"
              data-testid="question"
            >
              Question
            </ComposerBanner.Root>
          )}
          <div
            data-chat-composer-main-surface="true"
            data-testid="reply"
            className={composerMainSurfaceClassName()}
          >
            Reply
          </div>
        </form>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
  await using screen = await render(composer(true));
  const pixel = document.createElement("canvas").getContext("2d")!;
  const alpha = (slot: string, pseudo?: string) => {
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = getComputedStyle(screen.getByTestId(slot).element(), pseudo).backgroundColor;
    pixel.fillRect(0, 0, 1, 1);
    return pixel.getImageData(0, 0, 1, 1).data[3]! / 255;
  };

  try {
    root.dataset.windowTranslucency = "true";
    root.style.setProperty("--glass-opacity", "50%");
    for (const dark of [false, true]) {
      root.classList.toggle("dark", dark);
      expect(alpha("question", "::before")).toBe(1);
      expect(alpha("reply")).toBe(1);
    }

    root.dataset.windowTranslucency = "false";
    expect(alpha("question", "::before")).toBeCloseTo(0.5);
    expect(alpha("reply")).toBeCloseTo(0.5);

    root.dataset.windowTranslucency = "true";
    await screen.rerender(composer(false));
    expect(alpha("host", "::before")).toBeCloseTo(0.5);
  } finally {
    if (previousSetting === undefined) delete root.dataset.windowTranslucency;
    else root.dataset.windowTranslucency = previousSetting;
    root.style.setProperty("--glass-opacity", previousOpacity);
    root.classList.toggle("dark", wasDark);
  }
});
