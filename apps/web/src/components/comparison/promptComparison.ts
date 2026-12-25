import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

type AssistantReply = Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;

export function comparisonThreadIds(value: unknown): ThreadId[] {
  if (typeof value !== "string") return [];
  return [...new Set(value.split(","))]
    .filter((id) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))
    .map((id) => ThreadId.make(id));
}

export function firstPromptResult(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "messages">,
) {
  const run = projection.runs.find((candidate) => candidate.ordinal === 1);
  if (!run) return null;

  const replies = projection.turnItems.filter(
    (item): item is AssistantReply =>
      item.type === "assistant_message" &&
      item.runId === run.id &&
      item.parentItemId === null &&
      item.delivery !== "async" &&
      !item.streaming &&
      (item.phase === undefined || item.phase === "final_answer"),
  );
  const reply = replies.findLast((item) => item.phase === "final_answer") ?? replies.at(-1);
  const replyText = reply?.textOmitted
    ? projection.messages.find((message) => message.id === reply.messageId)?.text
    : reply?.text;

  return { run, replyText: replyText?.trim() ? replyText : null };
}
