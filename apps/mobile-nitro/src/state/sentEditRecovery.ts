import { createSentEditRecovery } from "@t3tools/client-runtime/state/sent-message-edit";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

const file = "sent-edits-v1.json";

export const sentEditRecovery = createSentEditRecovery({
  registry: appAtomRegistry,
  read: () => t3Platform().readDocumentFile(file),
  write: (contents) => t3Platform().writeDocumentFile(file, contents),
  setAside: (contents) => t3Platform().writeDocumentFile(`${file}.unreadable`, contents),
});
clearWhenEnvironmentRemoved(sentEditRecovery.clearEnvironment);
