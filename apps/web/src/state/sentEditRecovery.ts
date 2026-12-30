import { createSentEditRecovery } from "@t3tools/client-runtime/state/sent-message-edit";
import { appAtomRegistry } from "../rpc/atomRegistry";

const key = "ccode:sent-edits:v1";

export const sentEditRecovery = createSentEditRecovery({
  registry: appAtomRegistry,
  read: async () => localStorage.getItem(key) ?? undefined,
  write: async (contents) => localStorage.setItem(key, contents),
  setAside: async (contents) => localStorage.setItem(`${key}:unreadable`, contents),
  subscribe(refresh) {
    const onStorage = (event: StorageEvent) => {
      if (event.key === key || event.key === null) refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  },
  exclusive: (change) =>
    typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request(key, change)
      : change(),
});
