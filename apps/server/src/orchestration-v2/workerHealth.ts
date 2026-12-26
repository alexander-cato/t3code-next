import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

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

export function isDelegatedWorkerNudge(message: WorkerMessage) {
  return message.messageId.startsWith(`delegated-worker-nudge:${message.threadId}:`);
}

export function isDelegatedWorkerRestart(message: WorkerMessage) {
  return message.messageId.startsWith(`delegated-worker-restart:${message.threadId}:`);
}
