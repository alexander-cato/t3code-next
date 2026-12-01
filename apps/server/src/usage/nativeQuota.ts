import type { NativeQuotaProvider, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const optionalNumber = Schema.optional(Schema.Number);
const minimaxResponse = Schema.Struct({
  model_remains: Schema.Array(
    Schema.Struct({
      model_name: Schema.NonEmptyString,
      current_interval_total_count: optionalNumber,
      current_interval_usage_count: optionalNumber,
      current_weekly_total_count: optionalNumber,
      current_weekly_usage_count: optionalNumber,
      end_time: optionalNumber,
      weekly_end_time: optionalNumber,
    }),
  ),
});
const glmResponse = Schema.Struct({
  data: Schema.Struct({
    limits: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        unit: optionalNumber,
        number: optionalNumber,
        percentage: optionalNumber,
        nextResetTime: optionalNumber,
      }),
    ),
  }),
});
const kimiQuota = Schema.Struct({
  limit: Schema.NumberFromString,
  used: Schema.NumberFromString,
  resetTime: Schema.optional(Schema.String),
});
const kimiResponse = Schema.Struct({
  usage: Schema.optional(kimiQuota),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        window: Schema.Struct({ duration: Schema.Number, timeUnit: Schema.String }),
        detail: kimiQuota,
      }),
    ),
  ),
});

function window(
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  label: string,
  used: number | undefined,
  reset: number | string | undefined,
): ServerProviderUsageWindow[] {
  if (used === undefined || !Number.isFinite(used)) return [];
  const date = DateTime.make(reset ?? NaN);
  return [
    {
      id,
      kind,
      label,
      usedPercent: Math.min(Math.max(used, 0), 100),
      ...(Option.isSome(date) && DateTime.toEpochMillis(date.value) > 0
        ? { resetsAt: DateTime.formatIso(date.value) }
        : {}),
    },
  ];
}

function percentage(used: number | undefined, total: number | undefined) {
  return used !== undefined && total !== undefined && total > 0 ? (100 * used) / total : undefined;
}

function consumedFromRemaining(remaining: number | undefined, total: number | undefined) {
  return remaining !== undefined && total !== undefined
    ? percentage(total - remaining, total)
    : undefined;
}

export function readNativeQuota(provider: NativeQuotaProvider, payload: unknown) {
  switch (provider) {
    case "minimax": {
      const response = Schema.decodeUnknownOption(minimaxResponse)(payload);
      if (Option.isNone(response)) return [];
      return response.value.model_remains.flatMap((item) => [
        ...window(
          `${item.model_name}-session`,
          "session",
          `${item.model_name} · 5h`,
          consumedFromRemaining(
            item.current_interval_usage_count,
            item.current_interval_total_count,
          ),
          item.end_time,
        ),
        ...window(
          `${item.model_name}-weekly`,
          "weekly",
          `${item.model_name} · Weekly`,
          consumedFromRemaining(item.current_weekly_usage_count, item.current_weekly_total_count),
          item.weekly_end_time,
        ),
      ]);
    }
    case "glm": {
      const response = Schema.decodeUnknownOption(glmResponse)(payload);
      if (Option.isNone(response)) return [];
      return response.value.data.limits.flatMap((item) => {
        if (item.type === "TOKENS_LIMIT" || item.type === "CREDIT_LIMIT") {
          if (item.unit === 3 && item.number === 5)
            return window("session", "session", "5h", item.percentage, item.nextResetTime);
          if (item.unit === 6)
            return window("weekly", "weekly", "Weekly", item.percentage, item.nextResetTime);
          return [];
        }
        return item.type === "TIME_LIMIT" && item.unit === 5 && item.number === 1
          ? window("mcp", "monthly", "MCP", item.percentage, item.nextResetTime)
          : [];
      });
    }
    case "kimi": {
      const response = Schema.decodeUnknownOption(kimiResponse)(payload);
      if (Option.isNone(response)) return [];
      const { usage, limits } = response.value;
      const session = limits?.find(
        ({ window }) => window.duration === 300 && window.timeUnit === "TIME_UNIT_MINUTE",
      )?.detail;
      return [
        ...(session
          ? window(
              "session",
              "session",
              "5h",
              percentage(session.used, session.limit),
              session.resetTime,
            )
          : []),
        ...(usage
          ? window("plan", "other", "Plan", percentage(usage.used, usage.limit), usage.resetTime)
          : []),
      ];
    }
  }
}
