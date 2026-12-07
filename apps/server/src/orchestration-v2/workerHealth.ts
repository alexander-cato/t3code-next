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

/** Only the orchestrator's own turns carry this, so other chats' context does not grow. */
export const orchestratorInstructions =
  "[This chat is the project's orchestrator. Answer questions yourself, and hand real work to workers with the t3_hub tool: add each task with enqueue true. Every worker gets its own worktree. You get a message when a task you queued finishes or needs attention, so end your turn instead of waiting for it.]";

type WorkerMessage = { readonly threadId: ThreadId; readonly messageId: MessageId };

export const legacyHubWorkerModeCeiling = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
} as const;

export const isHubWorkerThread = (threadId: ThreadId) => threadId.startsWith("hub-worker:");

export function isHubWorkerWork(message: WorkerMessage) {
  return (
    isHubWorkerThread(message.threadId) &&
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
    (isHubWorkerThread(message.threadId) &&
      message.messageId.startsWith(`hub-nudge:${message.threadId}:`))
  );
}

export function isDelegatedWorkerRestart(message: WorkerMessage) {
  return message.messageId.startsWith(`delegated-worker-restart:${message.threadId}:`);
}
