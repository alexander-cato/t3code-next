import { createSentEditRecovery } from "@t3tools/client-runtime/state/sent-message-edit";
import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";

async function revisionFile(name = "sent-edits-v1.json") {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, name);
}

export const sentEditRecovery = createSentEditRecovery({
  registry: appAtomRegistry,
  read: async () => {
    const file = await revisionFile();
    return file.exists ? file.text() : undefined;
  },
  write: async (contents) => writeFileAtomically(await revisionFile(), contents),
  setAside: async (contents) =>
    writeFileAtomically(await revisionFile("sent-edits-v1.json.unreadable"), contents),
});
