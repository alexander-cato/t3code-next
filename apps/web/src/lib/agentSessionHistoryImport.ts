import type { AgentSessionImportResult } from "@t3tools/contracts/agentSessions";
import { mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

export interface AgentSessionHistoryImportTotals {
  readonly importedCount: number;
  readonly skippedCount: number;
  /** Threads with agent history that could not be safely matched with their CCode turns. */
  readonly conflictedCount: number;
  /** Sessions left when paging stopped: the server kept deferring them, or a page failed. */
  readonly remainingCount: number;
  /** Discovery hit its file limits, so older sessions may be missing even after every page. */
  readonly truncated: boolean;
  readonly failed: boolean;
}

export const EMPTY_HISTORY_IMPORT_TOTALS: AgentSessionHistoryImportTotals = {
  importedCount: 0,
  skippedCount: 0,
  conflictedCount: 0,
  remainingCount: 0,
  truncated: false,
  failed: false,
};

/**
 * Asks for pages until the server has nothing left. Each page records what it read, so the
 * remaining count falls; a page that does not lower it would repeat forever, so paging stops
 * and reports what is left instead.
 */
export async function importAgentSessionHistoryPages(
  importPage: () => Promise<AgentSessionImportResult | null>,
  onPage?: (totals: AgentSessionHistoryImportTotals) => void,
): Promise<AgentSessionHistoryImportTotals> {
  let totals = EMPTY_HISTORY_IMPORT_TOTALS;
  let previousRemaining = Number.POSITIVE_INFINITY;
  while (true) {
    const page = await importPage();
    if (page === null) return { ...totals, failed: true };
    totals = {
      // Each page reports only the sessions it imported, so imports add up.
      importedCount: totals.importedCount + page.importedCount,
      // Skips and conflicts are counted again on every page that reads them; the last page has
      // the full set. Older servers omit conflicts.
      skippedCount: page.skippedCount,
      conflictedCount: page.conflictedCount ?? 0,
      remainingCount: page.remainingCount,
      truncated: totals.truncated || page.truncated,
      failed: false,
    };
    onPage?.(totals);
    if (page.remainingCount === 0 || page.remainingCount >= previousRemaining) return totals;
    previousRemaining = page.remainingCount;
  }
}

/** Adds up the totals of several checkouts, each paged on its own. */
export function addHistoryImportTotals(
  left: AgentSessionHistoryImportTotals,
  right: AgentSessionHistoryImportTotals,
): AgentSessionHistoryImportTotals {
  return {
    importedCount: left.importedCount + right.importedCount,
    skippedCount: left.skippedCount + right.skippedCount,
    conflictedCount: left.conflictedCount + right.conflictedCount,
    remainingCount: left.remainingCount + right.remainingCount,
    truncated: left.truncated || right.truncated,
    failed: left.failed || right.failed,
  };
}

/** The finished import's toast; null when a failure already showed its own toast. */
export function describeHistoryImport(
  totals: AgentSessionHistoryImportTotals,
  resolve: MessageResolver = mSource,
): {
  readonly type: "success" | "warning";
  readonly title: string;
  readonly description: string | undefined;
} | null {
  const { importedCount, skippedCount, conflictedCount, remainingCount, truncated, failed } =
    totals;
  if (failed && importedCount === 0 && conflictedCount === 0) return null;
  const notes = [
    conflictedCount > 0
      ? resolve(
          msg`${plural({ count: conflictedCount }, { one: part`${{ count: conflictedCount }} thread has agent history that could not be safely matched with its CCode turns; that history was not imported.`, other: part`${{ count: conflictedCount }} threads have agent history that could not be safely matched with their CCode turns; that history was not imported.` })}`,
        )
      : null,
    skippedCount > 0
      ? resolve(
          msg`${plural({ count: skippedCount }, { one: part`${{ count: skippedCount }} session could not be read.`, other: part`${{ count: skippedCount }} sessions could not be read.` })}`,
        )
      : null,
    remainingCount > 0
      ? resolve(
          msg`${plural({ count: remainingCount }, { one: part`${{ count: remainingCount }} session is left; run the import again.`, other: part`${{ count: remainingCount }} sessions are left; run the import again.` })}`,
        )
      : null,
    truncated
      ? resolve(
          msg(
            "Some agent folders hold more sessions than one scan reads, so the oldest may be missing.",
          ),
        )
      : null,
  ].filter((note) => note !== null);
  return {
    type:
      failed || conflictedCount > 0 || skippedCount > 0 || remainingCount > 0 || truncated
        ? "warning"
        : "success",
    title:
      importedCount > 0
        ? resolve(
            msg`${plural({ count: importedCount }, { one: part`Imported ${{ count: importedCount }} thread`, other: part`Imported ${{ count: importedCount }} threads` })}`,
          )
        : conflictedCount > 0
          ? resolve(msg("Some history was not imported"))
          : resolve(msg("No new history to import")),
    description: notes.length === 0 ? undefined : notes.join(" "),
  };
}
