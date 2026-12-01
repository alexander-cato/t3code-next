import { describe, expect, it } from "vite-plus/test";
import { readNativeQuota } from "./nativeQuota.ts";

describe("readNativeQuota", () => {
  it("converts MiniMax remaining requests to usage and skips empty plans", () => {
    expect(
      readNativeQuota("minimax", {
        model_remains: [
          {
            model_name: "general",
            current_interval_total_count: 100,
            current_interval_usage_count: 12,
          },
          { model_name: "empty", current_interval_total_count: 0, current_interval_usage_count: 0 },
        ],
      }),
    ).toMatchObject([{ id: "general-session", usedPercent: 88 }]);
  });

  it("uses Kimi's usage counters when the ratios disagree", () => {
    expect(
      readNativeQuota("kimi", {
        usage: { limit: "100", used: "29" },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "100", used: "88" },
          },
        ],
        usages: { limit_5h: { used_ratio: 0 } },
      }),
    ).toMatchObject([
      { kind: "session", usedPercent: 88 },
      { kind: "other", usedPercent: 29 },
    ]);
  });

  it("distinguishes GLM weekly, five-hour, and MCP windows", () => {
    expect(
      readNativeQuota("glm", {
        data: {
          limits: [
            { type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 80 },
            { type: "TOKENS_LIMIT", unit: 6, percentage: 60 },
            { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 5 },
          ],
        },
      }),
    ).toMatchObject([
      { kind: "session", usedPercent: 80 },
      { kind: "weekly", usedPercent: 60 },
      { id: "mcp", usedPercent: 5 },
    ]);
  });
});
