import type { HostComputerUseMentionApp } from "@t3tools/contracts/hostComputerUse";
import { describe, expect, it } from "vite-plus/test";

import { matchComposerWindowItems } from "./composerWindowItems.ts";

const app = (name: string, ...titles: string[]): HostComputerUseMentionApp => ({
  name,
  windows: titles.map((title, index) => ({
    mentionId: `window_${name.toLowerCase().replaceAll(" ", "-")}-${index}`,
    title,
  })),
});
const apps = [
  app("Safari", "Pull requests", "Release notes"),
  app("TextEdit", "Notes"),
  app("Visual Studio Code", "ccode"),
  app("Mail", "Inbox"),
  app("Music", "Music"),
];
const rows = (query: string) => {
  const { named, titled } = matchComposerWindowItems(apps, query);
  const text = (items: typeof named) =>
    items.map((item) => [item.label, item.description].filter(Boolean).join(" · "));
  return { named: text(named), titled: text(titled) };
};

describe("matchComposerWindowItems", () => {
  it("offers a few apps before anything is typed, naming the front window each uses", () => {
    expect(rows("")).toEqual({
      named: [
        "Safari · Pull requests",
        "TextEdit · Notes",
        "Visual Studio Code · ccode",
        "Mail · Inbox",
      ],
      titled: [],
    });
  });

  it("lists every window of a named app, and keeps title matches apart", () => {
    expect(rows("saf")).toEqual({
      named: ["Safari · Pull requests", "Release notes · Safari"],
      titled: [],
    });
    expect(rows("notes")).toEqual({
      named: [],
      titled: ["Release notes · Safari", "Notes · TextEdit"],
    });
    expect(rows("studio code").named).toEqual(["Visual Studio Code · ccode"]);
  });

  it("matches only at the start of a word, so a file name rarely brings up a window", () => {
    expect(rows("ari")).toEqual({ named: [], titled: [] });
    expect(rows("src/mail.ts")).toEqual({ named: [], titled: [] });
  });
});
