import { DAILY_RECAP_MAX_LENGTH } from "@t3tools/contracts/threadNotes";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
// oxlint-disable effecttsgo/global-date -- Recap days follow the local calendar of the client that saves them.

import { mSource, msg, plural, part, type M } from "gt-i18n";

import { threadNeedsUser } from "./state/inboxBuckets.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { isThreadWorking } from "./state/threadInbox.ts";
import { NEEDS_YOU_LABEL } from "./threadStateCopy.ts";
import { wikiLinkFor } from "./wikiLinks.ts";

const EXCERPT_LENGTH = 200;

/** The local calendar day of an ISO time, `YYYY-MM-DD`. */
export function localDayOf(iso: string): string {
  return localDay(new Date(iso));
}

/** The local calendar day of a time, `YYYY-MM-DD`. */
function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

type RecapStatus = "waiting" | "running" | "failed" | "interrupted" | "done";

function recapStatus(thread: EnvironmentThreadShell): RecapStatus {
  if (threadNeedsUser(thread)) return "waiting";
  if (isThreadWorking(thread)) return "running";
  if (thread.latestRun?.status === "failed") return "failed";
  if (thread.latestRun?.status === "interrupted") return "interrupted";
  return "done";
}

function statusLabel(status: RecapStatus, resolve: M): string {
  switch (status) {
    case "waiting":
      return resolve(NEEDS_YOU_LABEL);
    case "running":
      return resolve(msg("Still running"));
    case "failed":
      return resolve(msg("Failed"));
    case "interrupted":
      return resolve(msg("Stopped"));
    case "done":
      return resolve(msg("Done"));
  }
}

function activityTimes(thread: EnvironmentThreadShell): string[] {
  return [
    thread.createdAt,
    thread.latestUserMessageAt,
    thread.latestRun?.requestedAt ?? null,
    thread.latestRun?.completedAt ?? null,
  ].filter((value): value is string => value !== null);
}

function excerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= EXCERPT_LENGTH ? line : `${line.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…`;
}

export interface DailyRecapDraft {
  readonly title: string;
  readonly markdown: string;
  readonly threadCount: number;
}

/**
 * One environment's threads with activity on `day`, grouped by project. Threads link with
 * `[[title]]`, so a saved recap opens them like a note does.
 */
export function buildDailyRecap(input: {
  readonly day: string;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projectName: (thread: EnvironmentThreadShell) => string;
  readonly dayOf?: (iso: string) => string;
  readonly resolve?: M;
}): DailyRecapDraft {
  const resolve = input.resolve ?? mSource;
  const dayOf = input.dayOf ?? localDayOf;
  const threads = input.threads.filter(
    (thread) =>
      thread.deletedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      activityTimes(thread).some((time) => dayOf(time) === input.day),
  );
  const byProject = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of threads) {
    const name = input.projectName(thread);
    byProject.set(name, [...(byProject.get(name) ?? []), thread]);
  }
  const counts = { waiting: 0, running: 0, failed: 0, interrupted: 0, done: 0 };
  const sections = [...byProject.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([project, projectThreads]) => {
      const lines = [...projectThreads]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .map((thread) => {
          const status = recapStatus(thread);
          counts[status] += 1;
          const pullRequest = thread.pullRequests[0];
          const parts = [
            `- ${wikiLinkFor(thread.title)}: ${statusLabel(status, resolve)}`,
            ...(pullRequest === undefined
              ? []
              : [` · ${pullRequest.repository}#${pullRequest.number}`]),
          ];
          const latest = thread.source.latestVisibleMessage;
          const quote =
            latest !== null && latest.role === "assistant" && latest.text.trim().length > 0
              ? [`  > ${excerpt(latest.text)}`]
              : [];
          return [parts.join(""), ...quote].join("\n");
        });
      return `## ${project}\n\n${lines.join("\n")}`;
    });
  const title = resolve(msg`Recap for ${{ day: input.day }}`);
  const summary =
    threads.length === 0
      ? resolve(msg("No thread activity on this day."))
      : resolve(
          msg`${plural({ count: threads.length }, { one: part`${{ count: threads.length }} thread`, other: part`${{ count: threads.length }} threads` })}: ${{ done: counts.done + counts.interrupted }} done, ${{ waiting: counts.waiting }} waiting on you, ${{ running: counts.running }} still running, ${{ failed: counts.failed }} failed.`,
        );
  const markdown = [`# ${title}`, summary, ...sections].join("\n\n");
  return {
    title,
    markdown:
      markdown.length <= DAILY_RECAP_MAX_LENGTH
        ? markdown
        : `${markdown.slice(0, DAILY_RECAP_MAX_LENGTH - 2)}\n…`,
    threadCount: threads.length,
  };
}
