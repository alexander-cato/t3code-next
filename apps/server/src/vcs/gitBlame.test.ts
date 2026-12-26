import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { parseGitBlamePorcelain } from "./gitBlame.ts";
import { ReviewBlameResult } from "@t3tools/contracts/review";

const decodeBlameResult = Schema.decodeUnknownExit(ReviewBlameResult);
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);

const details = (author: string, time: number, summary: string, extra: Array<string> = []) => [
  `author ${author}`,
  `author-mail <${author.toLowerCase().replaceAll(" ", ".")}@example.com>`,
  `author-time ${time}`,
  "author-tz +0000",
  `committer ${author}`,
  `committer-mail <${author.toLowerCase().replaceAll(" ", ".")}@example.com>`,
  `committer-time ${time}`,
  "committer-tz +0000",
  `summary ${summary}`,
  ...extra,
];

const porcelain = [
  `${A} 1 1 2`,
  ...details("Ada Lovelace", 1_700_000_000, "Root commit", ["boundary"]),
  "filename notes/my file.txt",
  "\tfirst",
  `${A} 2 2`,
  "\tsecond",
  `${ZERO} 3 3 1`,
  ...details(
    "Not Committed Yet",
    1_800_000_000,
    "Version of notes/my file.txt from notes/my file.txt",
    [`previous ${B} notes/my file.txt`],
  ),
  "filename notes/my file.txt",
  "\tedited",
  `${B} 3 4 1`,
  ...details("Grace Hopper", 1_750_000_000, "Second commit", [`previous ${A} notes/my file.txt`]),
  "filename notes/my file.txt",
  "\t",
  `${A} 3 5 1`,
  "\tback to the root",
  "",
].join("\n");

describe("parseGitBlamePorcelain", () => {
  it("groups lines into runs, reusing commit details and leaving uncommitted lines null", () => {
    const result = parseGitBlamePorcelain(porcelain, false);
    expect(result).toEqual({
      commits: [
        {
          sha: A,
          author: "Ada Lovelace",
          authoredAt: "2023-11-14T22:13:20.000Z",
          summary: "Root commit",
        },
        {
          sha: B,
          author: "Grace Hopper",
          authoredAt: "2025-06-15T15:06:40.000Z",
          summary: "Second commit",
        },
      ],
      ranges: [
        { start: 1, count: 2, commit: 0 },
        { start: 3, count: 1, commit: null },
        { start: 4, count: 1, commit: 1 },
        { start: 5, count: 1, commit: 0 },
      ],
      truncated: false,
    });
    expect(decodeBlameResult(result)._tag).toBe("Success");
  });

  it("treats a 64-hex all-zero object id as uncommitted", () => {
    const sha256Zero = "0".repeat(64);
    const result = parseGitBlamePorcelain(
      [
        `${sha256Zero} 1 1 1`,
        ...details("Not Committed Yet", 1, "Version"),
        "filename a",
        "\tx",
        "",
      ].join("\n"),
      false,
    );
    expect(result).toEqual({
      commits: [],
      ranges: [{ start: 1, count: 1, commit: null }],
      truncated: false,
    });
  });

  it("returns no ranges for an empty file", () => {
    expect(parseGitBlamePorcelain("", false)).toEqual({
      commits: [],
      ranges: [],
      truncated: false,
    });
  });

  it("keeps only lines whose content arrived when the output was cut", () => {
    const afterEdited = porcelain.indexOf("\tedited\n") + "\tedited\n".length;
    for (const [cut, lines] of [
      [porcelain.indexOf(`${ZERO} 3 3 1`) + 10, 2],
      [porcelain.indexOf("\tedited") + 3, 2],
      [afterEdited + 10, 3],
    ] as const) {
      const result = parseGitBlamePorcelain(porcelain.slice(0, cut), true);
      expect(result.truncated).toBe(true);
      expect(result.ranges).toEqual([
        { start: 1, count: 2, commit: 0 },
        ...(lines === 3 ? [{ start: 3, count: 1, commit: null }] : []),
      ]);
      expect(result.commits.map((commit) => commit.sha)).toEqual([A]);
    }
  });

  it("stops at output it does not recognize instead of misnumbering lines", () => {
    const result = parseGitBlamePorcelain(`${A} 1 2 1\n\tline\n`, false);
    expect(result).toEqual({ commits: [], ranges: [], truncated: true });
  });
});
