import { describe, expect, it } from "vite-plus/test";

import {
  parseWikiLinks,
  renderWikiLinks,
  resolveWikiLink,
  wikiLinkFor,
  wikiLinkQueryAt,
} from "./wikiLinks.ts";

describe("wiki links", () => {
  it("parses and renders links outside code, leaving unresolved ones as written", () => {
    const note = [
      "See [[Release plan]] and [[missing]].",
      "`[[inline code]]`",
      "```",
      "[[fenced]]",
      "```",
    ].join("\n");
    expect(parseWikiLinks(note)).toEqual(["Release plan", "missing"]);
    expect(
      renderWikiLinks(note, (title) =>
        title === "Release plan" ? `[${title}](/env/thread-1)` : null,
      ),
    ).toBe(
      [
        "See [Release plan](/env/thread-1) and [[missing]].",
        "`[[inline code]]`",
        "```",
        "[[fenced]]",
        "```",
      ].join("\n"),
    );
  });

  it("resolves titles loosely, preferring unarchived and then recent threads", () => {
    const threads = [
      { id: "old", title: "Release  Plan", updatedAt: "2026-11-01" },
      { id: "new", title: "release plan", updatedAt: "2026-11-02" },
      { id: "archived", title: "Release plan", updatedAt: "2026-11-03", archivedAt: "2026-11-03" },
    ];
    expect(resolveWikiLink(" RELEASE plan ", threads)?.id).toBe("new");
    expect(resolveWikiLink("Other", threads)).toBeNull();
    expect(wikiLinkFor("Fix [auth]\nflow")).toBe("[[Fix auth flow]]");
    expect(resolveWikiLink("Fix auth flow", [{ id: "x", title: "Fix [auth] flow" }])?.id).toBe("x");
  });

  it("finds an unfinished link before the cursor", () => {
    expect(wikiLinkQueryAt("Notes [[Rel", 11)).toEqual({ start: 6, query: "Rel" });
    expect(wikiLinkQueryAt("Notes [[Rel]] more", 18)).toBeNull();
  });
});
