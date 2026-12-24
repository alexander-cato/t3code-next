import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, readThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { threadNotesEnvironment, threadNotesSupportedAtom } from "~/state/threadNotes";
import { useAtomCommand } from "~/state/use-atom-command";
import { createThreadExport } from "./useThreadExport.logic";

function downloadBytes(fileName: string, bytes: Uint8Array<ArrayBuffer>) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function projectName(threadRef: ScopedThreadRef) {
  const shell = readThreadShell(threadRef);
  if (shell === null) return null;
  return (
    readProjects().find(
      (project) =>
        project.environmentId === threadRef.environmentId && project.id === shell.projectId,
    )?.title ?? null
  );
}

/** Saves a thread as a ZIP of `thread.json` (the full timeline) and `thread.md` (for reading). */
export function useThreadExport() {
  const resolve = useMessages();
  const loadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const readNotes = useAtomCommand(threadNotesEnvironment.readNotes, { reportFailure: false });
  return createThreadExport({
    toasts: toastManager,
    resolve,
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
    download: downloadBytes,
    now: () => new Date().toISOString(),
  });
}
