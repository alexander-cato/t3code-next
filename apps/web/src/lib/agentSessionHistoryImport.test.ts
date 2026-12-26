import type { AgentSessionImportResult } from "@t3tools/contracts/agentSessions";
import { describe, expect, it } from "vite-plus/test";

import {
  addHistoryImportTotals,
  describeHistoryImport,
  EMPTY_HISTORY_IMPORT_TOTALS,
  importAgentSessionHistoryPages,
} from "./agentSessionHistoryImport";

const page = (
  importedCount: number,
  remainingCount: number,
  skippedCount = 0,
  truncated = false,
  conflictedCount?: number,
): AgentSessionImportResult => ({
  importedCount,
  skippedCount,
  remainingCount,
  truncated,
  ...(conflictedCount === undefined ? {} : { conflictedCount }),
});

describe("importAgentSessionHistoryPages", () => {
  it("keeps asking until nothing remains", async () => {
    const pages = [page(100, 150), page(100, 50, 2), page(50, 0, 2, true)];
    const totals = await importAgentSessionHistoryPages(async () => pages.shift() ?? null);
    expect(totals).toEqual({
      importedCount: 250,
      skippedCount: 2,
      conflictedCount: 0,
      remainingCount: 0,
      truncated: true,
      failed: false,
    });
    expect(pages).toEqual([]);
  });

  it("takes conflicts from the last page, like skips, so a conflict reread is not counted twice", async () => {
    // The server rereads a conflicted session on every page and reports it again.
    const pages = [page(100, 20, 1, false, 3), page(19, 0, 1, false, 3), page(0, 0)];
    const totals = await importAgentSessionHistoryPages(async () => pages.shift() ?? null);
    expect(totals).toMatchObject({ importedCount: 119, conflictedCount: 3, skippedCount: 1 });
    expect(pages).toHaveLength(1);
  });

  it("reads conflicts as 0 from an older server that does not report them", async () => {
    const pages = [page(5, 1), page(1, 0)];
    const totals = await importAgentSessionHistoryPages(async () => pages.shift() ?? null);
    expect(totals).toMatchObject({ importedCount: 6, conflictedCount: 0 });
    expect(describeHistoryImport(totals)).toEqual({
      type: "success",
      title: "Imported 6 threads",
      description: undefined,
    });
  });

  it("stops and reports what is left when a page makes no progress", async () => {
    let calls = 0;
    const totals = await importAgentSessionHistoryPages(async () => {
      calls += 1;
      return page(0, 3);
    });
    expect(calls).toBe(2);
    expect(totals).toMatchObject({ importedCount: 0, remainingCount: 3, failed: false });
  });

  it("reports a failed page with what was imported before it", async () => {
    const pages = [page(100, 10, 0, false, 2)];
    const totals = await importAgentSessionHistoryPages(async () => pages.shift() ?? null);
    expect(totals).toMatchObject({
      importedCount: 100,
      conflictedCount: 2,
      remainingCount: 10,
      failed: true,
    });
  });
});

describe("describeHistoryImport", () => {
  const totals = (patch: Partial<typeof EMPTY_HISTORY_IMPORT_TOTALS>) => ({
    ...EMPTY_HISTORY_IMPORT_TOTALS,
    ...patch,
  });

  it("warns about unmatched history without claiming anything was restored", () => {
    expect(describeHistoryImport(totals({ importedCount: 4, conflictedCount: 1 }))).toEqual({
      type: "warning",
      title: "Imported 4 threads",
      description:
        "1 thread has agent history that could not be safely matched with its CCode turns; that history was not imported.",
    });
  });

  it("says history was not imported when conflicts are the only outcome", () => {
    const summary = describeHistoryImport(totals({ conflictedCount: 2 }));
    expect(summary).toMatchObject({ type: "warning", title: "Some history was not imported" });
    expect(summary?.description).not.toMatch(/restored/i);
    expect(describeHistoryImport(totals({}))).toEqual({
      type: "success",
      title: "No new history to import",
      description: undefined,
    });
  });

  it("leaves a failure with nothing to report to the failure's own toast", () => {
    expect(describeHistoryImport(totals({ failed: true }))).toBeNull();
    expect(describeHistoryImport(totals({ failed: true, conflictedCount: 1 }))).not.toBeNull();
  });

  it("sums checkouts paged separately", () => {
    expect(
      addHistoryImportTotals(
        totals({ importedCount: 1, conflictedCount: 1, skippedCount: 1 }),
        totals({ importedCount: 2, conflictedCount: 2, truncated: true }),
      ),
    ).toEqual(totals({ importedCount: 3, conflictedCount: 3, skippedCount: 1, truncated: true }));
  });
});
