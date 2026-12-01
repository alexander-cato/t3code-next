import type { MessageId, OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";

export const WORKER_START_TIMEOUT = 3 * 60_000;
export const WORKER_IDLE_TIMEOUT = 10 * 60_000;
export const WORKER_NUDGE_TIMEOUT = 5 * 60_000;
export const WORKER_RECOVERY_LIMIT = 2;

export const workerToolTypes = [
  "command_execution",
  "dynamic_tool",
  "subagent",
  "compaction",
  "file_change",
  "file_search",
  "web_search",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

type WorkerMessage = { readonly threadId: ThreadId; readonly messageId: MessageId };

export const legacyHubWorkerModeCeiling = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
} as const;

export function isHubWorkerWork(message: WorkerMessage) {
  return (
    message.threadId.startsWith("hub-worker:") &&
    (message.messageId === `hub-message:${message.threadId}` ||
      message.messageId.startsWith(`hub-retry:${message.threadId}:`))
  );
}

export function isDelegatedWorkerNudge(message: WorkerMessage) {
  return message.messageId.startsWith(`delegated-worker-nudge:${message.threadId}:`);
}

export function isWorkerNudge(message: WorkerMessage) {
  return (
    isDelegatedWorkerNudge(message) ||
    (message.threadId.startsWith("hub-worker:") &&
      message.messageId.startsWith(`hub-nudge:${message.threadId}:`))
  );
}

export function isDelegatedWorkerRestart(message: WorkerMessage) {
  return message.messageId.startsWith(`delegated-worker-restart:${message.threadId}:`);
}
