// @effect-diagnostics globalDate:off - Recap days follow the local calendar of the client that saves them.
import { DAILY_RECAP_MAX_LENGTH, isListedThreadLineage } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { threadNeedsUser } from "./state/inboxBuckets.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { isThreadWorking } from "./state/threadInbox.ts";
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

function statusLabel(status: RecapStatus, resolve: MFunctionType): string {
  switch (status) {
    case "waiting":
      return resolve(msg("Waiting on you"));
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
  readonly resolve?: MFunctionType;
}): DailyRecapDraft {
  const resolve = input.resolve ?? mFallback;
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
  const title = resolve(msg("Recap for {day}", { day: input.day }));
  const summary =
    threads.length === 0
      ? resolve(msg("No thread activity on this day."))
      : resolve(
          msg(
            "{count, plural, one {{count} thread} other {{count} threads}}: {done} done, {waiting} waiting on you, {running} still running, {failed} failed.",
            {
              count: threads.length,
              done: counts.done + counts.interrupted,
              waiting: counts.waiting,
              running: counts.running,
              failed: counts.failed,
            },
          ),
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
