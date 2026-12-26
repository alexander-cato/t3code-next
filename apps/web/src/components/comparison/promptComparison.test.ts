import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { comparisonThreadIds, firstPromptResult } from "./promptComparison";

const at = DateTime.makeUnsafe("2026-12-09T00:00:00Z");
const threadId = ThreadId.make("thread");
const instanceId = ProviderInstanceId.make("replay");
const run: OrchestrationV2Run = {
  id: RunId.make("run-1"),
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "showcase" },
  providerThreadId: null,
  userMessageId: MessageId.make("prompt"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: at,
  startedAt: at,
  completedAt: at,
  checkpointId: null,
  contextHandoffId: null,
};

type Reply = Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;

function reply(text: string, overrides: Partial<Reply> = {}): Reply {
  return {
    id: TurnItemId.make(text),
    threadId,
    runId: run.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "assistant_message",
    text,
    messageId: MessageId.make(text),
    streaming: false,
    ...overrides,
  };
}

it("keeps the original final reply through a follow-up and skips commentary or subagent output", () => {
  const followup = { ...run, id: RunId.make("run-2"), ordinal: 2 };
  const finalReply = reply("final", { phase: "final_answer", text: "", textOmitted: true });
  const projection = {
    runs: [run, followup],
    turnItems: [
      reply("intermediate"),
      finalReply,
      reply("commentary", { phase: "commentary" }),
      reply("async", { delivery: "async" }),
      reply("subagent", { parentItemId: TurnItemId.make("parent"), phase: "final_answer" }),
      reply("newer turn", { runId: followup.id, phase: "final_answer" }),
    ],
    messages: [
      {
        id: finalReply.messageId,
        threadId,
        runId: run.id,
        nodeId: null,
        role: "assistant" as const,
        text: "Recovered final reply",
        streaming: false,
        attachments: [],
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: at,
        updatedAt: at,
      },
    ],
  };
  expect(firstPromptResult(projection)).toEqual({ run, replyText: "Recovered final reply" });
  expect(firstPromptResult({ ...projection, turnItems: [reply("unphased")] })?.replyText).toBe(
    "unphased",
  );
  expect(firstPromptResult({ ...projection, runs: [followup] })).toBeNull();
});

it("keeps unique valid thread IDs in launch order", () => {
  const first = "1bc7f09c-e14a-4f75-962e-83d573ec5741";
  const second = "2bc7f09c-e14a-4f75-962e-83d573ec5741";
  expect(comparisonThreadIds(`${second},malformed,${first},${second}`)).toEqual([second, first]);
});
