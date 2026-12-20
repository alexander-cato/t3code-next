import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const title = "Earlier work";
    const thread = await t3.thread({ project, title, messages: ["first", "second"] });
    await t3.open(thread);
    // The dev server compiles the thread route on this first visit, behind the splash screen.
    // Let that finish so the assertion below times the history alone.
    await screen.getByRole("heading", title, { exact: true }).waitFor();

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
