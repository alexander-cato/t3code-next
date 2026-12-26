import {
  BROWSER_HISTORY_IMPORT_LIMIT,
  type ImportedBrowserHistoryEntry,
} from "@t3tools/contracts/browserImport";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { BrowserImportEngine } from "./Sources.ts";

const CHROMIUM_EPOCH_MS = 11_644_473_600_000;
const SAFARI_EPOCH_MS = 978_307_200_000;
const CANDIDATE_LIMIT = BROWSER_HISTORY_IMPORT_LIMIT * 10;

export const readHistoryDatabase = Effect.fn("BrowserImport.readHistoryDatabase")(function* (
  engine: BrowserImportEngine,
  filename: string,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      engine === "chromium"
        ? yield* sql`
          select url, substr(title, 1, 512) as title, cast(last_visit_time as real) as visited
          from urls
          where last_visit_time > 0 and hidden = 0 and length(url) <= 2048
          order by last_visit_time desc, id desc limit ${CANDIDATE_LIMIT}
        `
        : engine === "firefox"
          ? yield* sql`
            select url, substr(title, 1, 512) as title, cast(last_visit_date as real) as visited
            from moz_places
            where last_visit_date > 0 and hidden = 0 and length(url) <= 2048
            order by last_visit_date desc, id desc limit ${CANDIDATE_LIMIT}
          `
          : yield* sql`
            select item.url, substr(visit.title, 1, 512) as title, visit.visit_time as visited
            from history_visits as visit
            join history_items as item on item.id = visit.history_item
            where length(item.url) <= 2048
            order by visit.visit_time desc, visit.id desc limit ${CANDIDATE_LIMIT}
          `;
    const now = yield* Clock.currentTimeMillis;
    const entries = new Map<string, ImportedBrowserHistoryEntry>();
    for (const row of rows) {
      if (typeof row.url !== "string" || typeof row.visited !== "number") continue;
      const url = URL.parse(row.url);
      if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
      // Browser history may contain sign-in links. Drop URL credentials, queries and fragments.
      url.username = url.password = url.search = url.hash = "";
      if (url.href.length > 2048 || entries.has(url.href)) continue;
      const at =
        engine === "safari"
          ? row.visited * 1000 + SAFARI_EPOCH_MS
          : row.visited / 1000 - (engine === "chromium" ? CHROMIUM_EPOCH_MS : 0);
      const lastVisitedAt = Math.trunc(at);
      if (!Number.isSafeInteger(lastVisitedAt) || lastVisitedAt <= 0 || lastVisitedAt > now)
        continue;
      const title = typeof row.title === "string" ? row.title.trim().slice(0, 512) : "";
      entries.set(url.href, { url: url.href, lastVisitedAt, ...(title ? { title } : {}) });
      if (entries.size >= BROWSER_HISTORY_IMPORT_LIMIT) break;
    }
    return [...entries.values()];
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
});
