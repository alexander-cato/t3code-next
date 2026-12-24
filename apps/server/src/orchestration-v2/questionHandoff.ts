import { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";

export function questionHandoffInstructions({
  threadId,
  requestId,
}: NonNullable<OrchestrationV2Notification["sourceQuestion"]>) {
  return `Use t3_pending_request with action read, threadId ${threadId}, and requestId ${requestId}. Use action respond when the task or existing instructions already answer it. If a new decision or permission is needed, direct the user to the original prompt in the agent's chat. Do not open another user-input prompt or forward an answer the user submits there. If the request is no longer pending, it needs no further action.`;
}
