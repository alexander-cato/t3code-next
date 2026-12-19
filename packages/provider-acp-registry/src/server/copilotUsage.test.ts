import { assert, it } from "@effect/vitest";

import { copilotUsageRecord } from "./copilotUsage.ts";

it("does not bill cached tokens twice, since Copilot counts them in its input too", () => {
  const record = copilotUsageRecord({
    id: 1,
    session_id: "s1",
    model: "gpt-5.6-luna",
    created_at: 1_000,
    input_tokens: 1_000,
    output_tokens: 50,
    cache_read_tokens: 700,
    cache_write_tokens: 200,
    reasoning_tokens: 20,
    total_nano_aiu: 608_825_000,
  });
  assert.deepStrictEqual(record.totals, {
    uncachedInputTokens: 100,
    cachedInputTokens: 700,
    cacheCreationTokens: 200,
    outputTokens: 50,
    reasoningTokens: 20,
  });
  assert.approximately(record.reportedCostUsd ?? 0, 0.00608825, 1e-9);
});
