import { makeSqliteUsageReader } from "@t3tools/provider-core/server/sqliteUsage";
import { tokenCount, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

/** Where Devin keeps its sign-in and session history; it ignores `XDG_*` on Windows. */
export const resolveDevinDataDir = Effect.fn("resolveDevinDataDir")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostHome = yield* HostProcess.HomeDirectory;
  if (platform === "win32") {
    const home = environment.USERPROFILE || hostHome;
    return path.join(environment.APPDATA || path.join(home, "AppData", "Roaming"), "devin");
  }
  const home = environment.HOME || hostHome;
  return path.join(environment.XDG_DATA_HOME || path.join(home, ".local", "share"), "devin");
});

/** Devin writes versions with dashes and appends the thinking level and speed to its model IDs. */
function devinRateModel(model: string): string {
  const base = model
    .replace(/-(?:priority|fast)$/, "")
    .replace(/-(?:none|minimal|low|medium|high|xhigh|max)$/, "")
    .replace(/^((?:gpt|gemini|swe)-\d+)-(\d+)(?=-|$)/, "$1.$2");
  if (base.startsWith("swe-")) return `cognition/${base}`;
  return base.startsWith("gemini-") ? `gemini/${base}` : base;
}

interface DevinUsageRow {
  readonly row_id: number;
  readonly session_id: string;
  readonly created_at: number;
  readonly request_id: string | null;
  readonly model: string | null;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_creation_tokens: unknown;
  readonly cache_creation_1h_tokens: unknown;
}

function devinUsageRecords(rows: readonly DevinUsageRow[]): readonly UsageRecord[] {
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    // Devin rewrites a session's history, hours later at times, so one request has several rows.
    const key = row.request_id ?? `${row.session_id}:${row.row_id}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const model = row.model || "unknown";
    const cacheCreation1hTokens = tokenCount(row.cache_creation_1h_tokens);
    return [
      {
        provider: "devin" as const,
        timestampMs: row.created_at * 1000,
        model,
        rateModel: devinRateModel(model),
        sessionId: row.session_id,
        totals: {
          uncachedInputTokens: tokenCount(row.input_tokens),
          cachedInputTokens: tokenCount(row.cache_read_tokens),
          cacheCreationTokens: tokenCount(row.cache_creation_tokens),
          outputTokens: tokenCount(row.output_tokens),
          reasoningTokens: 0,
        },
        ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
        // Devin meters its plans in credits, which have no dollar value here.
        reportedCostUsd: null,
        speed: model.endsWith("-priority") ? ("fast" as const) : ("standard" as const),
        dedupeKey: `devin:${key}`,
      },
    ];
  });
}

export const devinUsageReader = makeSqliteUsageReader<unknown, Path.Path>({
  provider: "devin",
  rateModel: devinRateModel,
  unreadableMessage: "Some Devin history could not be read.",
  databasePath: Effect.fnUntraced(function* (environment) {
    const path = yield* Path.Path;
    return path.join(yield* resolveDevinDataDir(environment), "cli", "sessions.db");
  }),
  // Reads whole sessions: a copy can fall in the window when its request does not.
  read: (sql, sinceMs) =>
    sql
      .unsafe<DevinUsageRow>(
        `SELECT node.row_id, node.session_id, node.created_at,
           node.chat_message ->> '$.metadata.request_id' AS request_id,
           COALESCE(NULLIF(node.chat_message ->> '$.metadata.generation_model', ''), session.model) AS model,
           node.chat_message ->> '$.metadata.metrics.input_tokens' AS input_tokens,
           node.chat_message ->> '$.metadata.metrics.output_tokens' AS output_tokens,
           node.chat_message ->> '$.metadata.metrics.cache_read_tokens' AS cache_read_tokens,
           node.chat_message ->> '$.metadata.metrics.cache_creation_tokens' AS cache_creation_tokens,
           node.chat_message ->> '$.metadata.metrics.cache_creation_1h_tokens' AS cache_creation_1h_tokens
         FROM message_nodes AS node
         LEFT JOIN sessions AS session ON session.id = node.session_id
         WHERE node.session_id IN (SELECT session_id FROM message_nodes WHERE created_at >= ?)
           AND CASE WHEN json_valid(node.chat_message)
             THEN node.chat_message ->> '$.role' = 'assistant'
               AND json_type(node.chat_message, '$.metadata.metrics') = 'object' END
         ORDER BY node.row_id`,
        [Math.floor(sinceMs / 1000)],
      )
      .pipe(Effect.map(devinUsageRecords)),
});
