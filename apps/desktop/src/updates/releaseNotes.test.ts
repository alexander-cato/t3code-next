import { describe, expect, it } from "vite-plus/test";

import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";

describe("normalizeDesktopUpdateReleaseNotes", () => {
  it("preserves version and threshold comparisons mixed with HTML", () => {
    const releaseNotes = normalizeDesktopUpdateReleaseNotes(
      "- Warn on Node < 24\n- Allow files > 1 MB\n- <b>Fix</b> flags",
      "1.2.2",
      "1.2.3",
      "latest",
    );
    expect(releaseNotes).toEqual([
      {
        version: "1.2.3",
        items: ["Fix flags", "Allow files > 1 MB", "Warn on Node < 24"],
        totalItems: 3,
      },
    ]);
  });

  it("shows all changes in newest-first order", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- feat: first change",
        "- fix: second change",
        "- fix: third change",
        "- fix: fourth change",
        "- fix: fifth change",
        "- fix: sixth change",
        "- fix: seventh change",
        "- fix: eighth change",
        "- fix(web): keep long task drawers usable on small screens by @human in #8313",
        "- fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
        "## New Contributors",
        "- @human made their first contribution in #8435",
        "**Full Changelog**: https://github.com/pingdotgg/t3code/compare/old...new",
      ].join("\n"),
      "0.0.36-nightly.20260828.1212",
      "0.0.36-nightly.20260828.1213",
      "nightly",
    );

    expect(result).toEqual([
      {
        version: "0.0.36-nightly.20260828.1213",
        releasedAt: "2026-08-28",
        items: [
          "Handle child approvals, stops, and model catalogs",
          "Keep long task drawers usable on small screens",
          "Eighth change",
          "Seventh change",
          "Sixth change",
          "Fifth change",
          "Fourth change",
          "Third change",
          "Second change",
          "First change",
        ],
        sections: [
          {
            kind: "new",
            items: ["First change"],
          },
          {
            kind: "fixes",
            items: [
              "Handle child approvals, stops, and model catalogs",
              "Keep long task drawers usable on small screens",
              "Eighth change",
              "Seventh change",
              "Sixth change",
              "Fifth change",
              "Fourth change",
              "Third change",
              "Second change",
            ],
          },
        ],
        totalItems: 10,
      },
    ]);
  });

  it("excludes a GitHub HTML contributor section", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<h2>What's Changed</h2><ul><li>Older fix</li><li>Newer <code>shortcut</code>fix</li></ul>" +
        "<h2>New Contributors</h2><ul><li>@human made their first contribution</li></ul>" +
        "<h2>Full Changelog</h2>",
      "1.2.2",
      "1.2.3",
      "latest",
    );

    expect(result).toEqual([
      { version: "1.2.3", items: ["Newer shortcut fix", "Older fix"], totalItems: 2 },
    ]);
  });

  it("retains a legacy summary when the folded section has no change list", () => {
    const fixes = Array.from({ length: 9 }, (_, index) => `- Fix ${index + 1} (#${index + 1})`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "**v1.2.4** · 12 changes from 3 contributors",
        "## Highlights",
        "Link machines (beta).",
        "## Fixes",
        ...fixes,
        "<details>",
        "<summary>Full changelog</summary>",
        "* fix: raw entry by @human in https://github.com/pingdotgg/t3code/pull/1",
        "</details>",
      ].join("\n"),
      "1.2.3",
      "1.2.4",
      "latest",
      "2026-10-29T10:00:00.000Z",
    );

    expect(result).toEqual([
      {
        version: "1.2.4",
        releasedAt: "2026-10-29T10:00:00.000Z",
        stats: "12 changes from 3 contributors",
        intro: "Link machines (beta).",
        items: fixes.map((_, index) => `Fix ${index + 1}`),
        totalItems: 10,
      },
    ]);
  });
  it("keeps every skipped release, with overlapping changes attributed to the earliest one", () => {
    const nightly = (build: number) => `1.2.3-nightly.20261208.${build}`;
    const entries = Array.from({ length: 10 }, (_, build) => ({
      version: nightly(build),
      note: `- Fix ${build}`,
    }));
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        ...entries.toReversed(),
        {
          version: nightly(8),
          note: "- This duplicate version should be ignored",
        },
        { version: "1.2.3-preview.20261208.4", note: "- Preview only" },
      ].map((entry) =>
        entry.version === nightly(8) && entry.note === "- Fix 8"
          ? {
              ...entry,
              note: `- Summary of other changes

<details>
<summary>Full changelog</summary>

## What's Changed
- fix(web): Fix 2 by @dev in https://github.com/example/repo/pull/2
- Fix 8
## New Contributors
- New contributor
</details>`,
            }
          : entry,
      ),
      nightly(1),
      nightly(8),
      "nightly",
    );

    expect(result.map(({ version, items }) => [version, items])).toEqual(
      [8, 7, 6, 5, 4, 3, 2].map((build) => [nightly(build), [`Fix ${build}`]]),
    );
  });
  it("keeps distinct fixes with the same title and deduplicates the same PR", () => {
    const notes = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "1.0.1",
          note: "- fix: restore pane focus [PR](https://github.com/example/repo/pull/100)",
        },
        {
          version: "1.0.2",
          note: '- fix: restore pane focus <a href="https://github.com/example/repo/pull/101">PR</a>\n- restore focus by @dev in https://github.com/example/repo/pull/100',
        },
      ],
      "1.0.0",
      "1.0.2",
      "latest",
      undefined,
      "example/repo",
    );
    expect(notes.map(({ version, items }) => [version, items])).toEqual([
      ["1.0.2", ["Restore pane focus PR"]],
      ["1.0.1", ["Restore pane focus PR"]],
    ]);
  });
  it("collapses compare-sourced commits that repeat the same change", () => {
    const commits = (subjects: ReadonlyArray<[string, string]>) =>
      subjects.map(([sha, subject]) => ({ text: subject, sha }));
    const notes = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "1.0.1",
          changes: commits(
            Array.from({ length: 13 }, (_, index) => [
              `${index}`.padStart(40, "a"),
              "fix(orchestrator): localize needs-you request actions",
            ]),
          ),
        },
        {
          version: "1.0.2",
          changes: commits([
            ["b".repeat(40), "fix(orchestrator): localize needs-you request actions"],
            ["c".repeat(40), "feat(web): add a template gallery"],
          ]),
        },
      ],
      "1.0.0",
      "1.0.2",
      "latest",
    );
    expect(notes.map(({ version, items }) => [version, items])).toEqual([
      ["1.0.2", ["Add a template gallery"]],
      ["1.0.1", ["Localize needs-you request actions"]],
    ]);
  });
  it("keeps distinct PRs after an unlinked entry and stops a rejected PR returning", () => {
    const notes = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "1.0.1", note: "- restore focus" },
        {
          version: "1.0.2",
          note: [
            "- restore focus by @dev in https://github.com/example/repo/pull/100",
            "- restore focus by @dev in https://github.com/example/repo/pull/101",
          ].join("\n"),
        },
        {
          version: "1.0.3",
          note: "- revised restore focus by @dev in https://github.com/example/repo/pull/100",
        },
      ],
      "1.0.0",
      "1.0.3",
      "latest",
    );
    expect(notes.map(({ version, items }) => [version, items])).toEqual([
      ["1.0.2", ["Restore focus", "Restore focus"]],
      ["1.0.1", ["Restore focus"]],
    ]);
  });
  it("keeps non-PR attribution words and preserves reverts", () => {
    const notes = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "1.0.1",
          changes: [
            { text: "restore commands owned by @ops in staging", sha: "a".repeat(40) },
            { text: "restore commands owned by @ops in production", sha: "b".repeat(40) },
            { text: "feat: enable automatic updates", sha: "c".repeat(40) },
            { text: "revert: enable automatic updates", sha: "d".repeat(40) },
            {
              text: "fix(web): tune link underlines by @dependabot[bot] in https://github.com/example/repo/pull/7",
              sha: "e".repeat(40),
            },
          ],
        },
      ],
      "1.0.0",
      "1.0.1",
      "latest",
    );
    expect(notes[0]?.items).toEqual([
      "Tune link underlines",
      "Revert enable automatic updates",
      "Enable automatic updates",
      "Restore commands owned by @ops in production",
      "Restore commands owned by @ops in staging",
    ]);
  });
  it("groups generated notes under their type headings", () => {
    const notes = normalizeDesktopUpdateReleaseNotes(
      "## New\n\n- Add a template gallery\n\n## Fixes\n\n- Repair the sidebar\n- Repair the tray icon",
      "1.0.0",
      "1.0.1",
      "latest",
    );
    expect(notes[0]?.sections).toEqual([
      { kind: "new", items: ["Add a template gallery"] },
      { kind: "fixes", items: ["Repair the sidebar", "Repair the tray icon"] },
    ]);
    expect(notes[0]?.items).toEqual([
      "Add a template gallery",
      "Repair the sidebar",
      "Repair the tray icon",
    ]);
  });
  it("groups compare-sourced entries by conventional type and dedupes merged PRs", () => {
    const notes = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "1.0.1",
          changes: [
            {
              text: "feat(web): add a template gallery",
              sha: "a".repeat(40),
              pullRequest: "pr:example/repo#42",
            },
            {
              text: "fix(web): repair the sidebar",
              sha: "b".repeat(40),
              pullRequest: "pr:example/repo#57",
            },
            { text: "chore: record the build stamp", sha: "c".repeat(40) },
            {
              text: "feat(web): add a template gallery",
              sha: "d".repeat(40),
              pullRequest: "pr:example/repo#42",
            },
          ],
        },
      ],
      "1.0.0",
      "1.0.1",
      "latest",
    );
    expect(notes[0]?.sections).toEqual([
      { kind: "new", items: ["Add a template gallery"] },
      { kind: "fixes", items: ["Repair the sidebar"] },
      { kind: "other", items: ["Record the build stamp"] },
    ]);
  });
  it("uses the release entry's attributed PR before a PR linked in its title", () => {
    const notes = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "1.0.1",
          note: "- Fix keys by @dev in https://github.com/example/repo/pull/100",
        },
        {
          version: "1.0.2",
          note: "- Follow up on [the previous fix](https://github.com/example/repo/pull/100) by @dev in https://github.com/example/repo/pull/101",
        },
      ],
      "1.0.0",
      "1.0.2",
      "latest",
    );
    expect(notes.map(({ version }) => version)).toEqual(["1.0.2", "1.0.1"]);
  });
});
