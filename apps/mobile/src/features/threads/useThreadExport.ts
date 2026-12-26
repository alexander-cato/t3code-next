import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { shareGeneratedAttachment } from "../../lib/attachmentDownload";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentProjects } from "../../state/projects";
import { threadNotesEnvironment, threadNotesSupportedAtom } from "../../state/threadNotes";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { createThreadExport } from "./useThreadExport.logic";

function projectName(threadRef: ScopedThreadRef) {
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
  if (shell === null) return null;
  return (
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .find(
        (project) =>
          project.environmentId === threadRef.environmentId && project.id === shell.projectId,
      )?.title ?? null
  );
}

/** Shares a thread as a ZIP of `thread.json` and `thread.md`, like the web `/export`. */
export function useThreadExport() {
  const messages = useMessages();
  const loadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const readNotes = useAtomCommand(threadNotesEnvironment.readNotes, { reportFailure: false });
  return createThreadExport({
    alert: (title, message) => Dialog.alert(title, message),
    resolve: messages,
    notesSupported: (threadRef) =>
      appAtomRegistry.get(threadNotesSupportedAtom(threadRef.environmentId)),
    loadTranscript: (threadRef) =>
      loadTranscript({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
    readNotes: (threadRef) =>
      readNotes({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
    projectName,
    share: (fileName, bytes) =>
      shareGeneratedAttachment({
        bytes,
        attachment: { name: fileName, mimeType: "application/zip" },
        signal: new AbortController().signal,
      }),
    now: () => new Date().toISOString(),
  });
}
