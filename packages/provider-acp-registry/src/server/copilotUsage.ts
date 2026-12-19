import { makeSqliteUsageReader } from "@t3tools/provider-core/server/sqliteUsage";
import { tokenCount, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

/** GitHub sells an AI credit for $0.01; the CLI records what each request cost in billionths. */
const USD_PER_NANO_CREDIT = 0.01 / 1e9;

interface CopilotUsageRow {
  readonly id: number;
  readonly session_id: string;
  readonly model: string;
  readonly created_at: number;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_write_tokens: unknown;
  readonly reasoning_tokens: unknown;
  readonly total_nano_aiu: unknown;
}

export function copilotUsageRecord(row: CopilotUsageRow): UsageRecord {
  const cachedInputTokens = tokenCount(row.cache_read_tokens);
  const cacheCreationTokens = tokenCount(row.cache_write_tokens);
  const nanoCredits = tokenCount(row.total_nano_aiu);
  return {
    provider: "copilot",
    timestampMs: row.created_at * 1000,
    model: row.model,
    rateModel: copilotRateModel(row.model),
    sessionId: row.session_id,
    totals: {
      // Copilot's input count includes the tokens it read from and wrote to the cache.
      uncachedInputTokens: Math.max(
        0,
        tokenCount(row.input_tokens) - cachedInputTokens - cacheCreationTokens,
      ),
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens: tokenCount(row.output_tokens),
      reasoningTokens: tokenCount(row.reasoning_tokens),
    },
    reportedCostUsd: nanoCredits > 0 ? nanoCredits * USD_PER_NANO_CREDIT : null,
    speed: "standard",
    dedupeKey: `copilot:${row.session_id}:${row.id}`,
  };
}

const copilotRateModel = (model: string) => `github_copilot/${model}`;

export const copilotUsageReader = makeSqliteUsageReader<unknown, Path.Path>({
  provider: "copilot",
  rateModel: copilotRateModel,
  unreadableMessage: "Some GitHub Copilot history could not be read.",
  databasePath: Effect.fnUntraced(function* (environment) {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const home =
      (platform === "win32" ? environment.USERPROFILE : environment.HOME) ||
      (yield* HostProcess.HomeDirectory);
    return path.join(environment.COPILOT_HOME || path.join(home, ".copilot"), "session-store.db");
  }),
  read: Effect.fnUntraced(function* (sql, sinceMs) {
    // CLI versions from before it recorded usage leave a store without this table.
    const tables = yield* sql.unsafe(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assistant_usage_events'",
    );
    if (tables.length === 0) return [];
    const rows = yield* sql.unsafe<CopilotUsageRow>(
      `SELECT id, session_id, model, unixepoch(created_at) AS created_at, input_tokens,
         output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu
       FROM assistant_usage_events
       WHERE unixepoch(created_at) >= ?
       ORDER BY id`,
      [Math.floor(sinceMs / 1000)],
    );
    return rows.map(copilotUsageRecord);
  }),
});
