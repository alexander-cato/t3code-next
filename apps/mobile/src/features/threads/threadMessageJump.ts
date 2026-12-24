import type { MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";

// The destination consumes a palette or request-card jump when it finds the
// item. The expiry prevents an abandoned jump from affecting a later visit.
const PENDING_JUMP_MS = 30_000;
let pending: {
  readonly threadKey: string;
  readonly messageId: MessageId | TurnItemId;
  readonly at: number;
} | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(
  threadKey: string,
  messageId: MessageId | TurnItemId,
): void {
  pending = { threadKey, messageId, at: Date.now() };
  notify();
}

export function pendingThreadMessageJump(threadKey: string): MessageId | TurnItemId | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending.messageId
    : null;
}

export function finishThreadMessageJump(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = null;
  notify();
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
