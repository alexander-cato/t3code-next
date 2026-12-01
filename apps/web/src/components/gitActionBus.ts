type CommitPushHandler = () => void;

// The thread's git controls live in its details card, which mounts only while open, so a
// request made with the card closed waits briefly for the controls the card mounts.
const PENDING_REQUEST_WINDOW_MS = 2_000;

const handlersByThreadKey = new Map<string, CommitPushHandler[]>();
let pendingRequest: { readonly threadKey: string; readonly expiresAtMs: number } | null = null;

/** Runs Commit & push in the thread's own git controls; false when none are mounted yet. */
export function requestThreadCommitPush(threadKey: string): boolean {
  const handler = handlersByThreadKey.get(threadKey)?.at(-1);
  if (handler) {
    pendingRequest = null;
    handler();
    return true;
  }
  pendingRequest = { threadKey, expiresAtMs: Date.now() + PENDING_REQUEST_WINDOW_MS };
  return false;
}

/** The newest handler for a thread wins, and takes a request still waiting for it. */
export function registerThreadCommitPushHandler(
  threadKey: string,
  handler: CommitPushHandler,
): () => void {
  const handlers = handlersByThreadKey.get(threadKey) ?? [];
  handlers.push(handler);
  handlersByThreadKey.set(threadKey, handlers);
  if (pendingRequest?.threadKey === threadKey) {
    const fresh = pendingRequest.expiresAtMs >= Date.now();
    pendingRequest = null;
    if (fresh) handler();
  }
  return () => {
    const index = handlers.lastIndexOf(handler);
    if (index !== -1) handlers.splice(index, 1);
    if (handlers.length === 0 && handlersByThreadKey.get(threadKey) === handlers) {
      handlersByThreadKey.delete(threadKey);
    }
  };
}
