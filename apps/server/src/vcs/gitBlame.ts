import * as DateTime from "effect/DateTime";
import { ReviewBlameCommit, ReviewBlameResult } from "@t3tools/contracts/review";

const BLAME_LINE_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)(?: \d+)?$/;
const UNCOMMITTED_SHA = /^0+$/;

interface CommitDetails {
  author: string;
  authoredAt: string;
  summary: string;
}

const authoredAtIso = (seconds: string) => {
  const value = Number(seconds);
  return Number.isFinite(value) ? DateTime.formatIso(DateTime.makeUnsafe(value * 1000)) : "";
};

/**
 * Parses `git blame --porcelain` output into runs of final-file lines. Output cut at a byte cap
 * keeps only the lines whose content line arrived, so the ranges cover a prefix of the file.
 */
export function parseGitBlamePorcelain(
  stdout: string,
  outputTruncated: boolean,
): ReviewBlameResult {
  const lines = stdout.split("\n");
  // The last piece is "" after the final newline, or a partial line when the output was cut.
  lines.pop();
  const details = new Map<string, CommitDetails>();
  const indexBySha = new Map<string, number>();
  const commits: Array<ReviewBlameCommit> = [];
  const ranges: Array<{ start: number; count: number; commit: number | null }> = [];
  let pending: {
    readonly sha: string | null;
    readonly details: CommitDetails | null;
    readonly line: number;
  } | null = null;
  let nextLine = 1;
  let truncated = outputTruncated;

  for (const line of lines) {
    if (pending === null) {
      const header = BLAME_LINE_HEADER.exec(line);
      const headerSha = header?.[1];
      if (headerSha === undefined || Number(header?.[2]) !== nextLine) {
        truncated = true;
        break;
      }
      const sha = UNCOMMITTED_SHA.test(headerSha) ? null : headerSha;
      let commitDetails: CommitDetails | null = null;
      if (sha !== null) {
        commitDetails = details.get(sha) ?? { author: "", authoredAt: "", summary: "" };
        details.set(sha, commitDetails);
      }
      pending = { sha, details: commitDetails, line: nextLine };
      continue;
    }
    if (line.startsWith("\t")) {
      let commit: number | null = null;
      if (pending.sha !== null && pending.details !== null) {
        commit = indexBySha.get(pending.sha) ?? null;
        if (commit === null) {
          commit = commits.push({ sha: pending.sha, ...pending.details }) - 1;
          indexBySha.set(pending.sha, commit);
        }
      }
      const last = ranges.at(-1);
      if (
        last !== undefined &&
        last.commit === commit &&
        last.start + last.count === pending.line
      ) {
        last.count += 1;
      } else {
        ranges.push({ start: pending.line, count: 1, commit });
      }
      nextLine += 1;
      pending = null;
      continue;
    }
    const commit = pending.details;
    if (commit === null) continue;
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? "" : line.slice(space + 1);
    if (key === "author") commit.author = value;
    else if (key === "author-time") commit.authoredAt = authoredAtIso(value);
    else if (key === "summary") commit.summary = value;
  }

  return { commits, ranges, truncated };
}
