import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runThreadExport, type ThreadExportStep } from "@t3tools/client-runtime/thread-export";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

type RunSteps = Parameters<typeof runThreadExport<boolean>>[0];

const FAILURE_DESCRIPTIONS: Record<ThreadExportStep, string> = {
  transcript: msg("Try exporting the thread again."),
  notes: msg("The thread's notes could not be read. Try exporting again."),
  archive: msg("The ZIP could not be built. Try exporting again."),
  deliver: msg("The ZIP could not be shared. Try exporting again."),
};

/** The mobile export: shares the ZIP, or says why it could not, on every path. */
export function createThreadExport(deps: {
  readonly alert: (title: string, message: string) => void;
  readonly resolve: MessageResolver;
  readonly notesSupported: (threadRef: ScopedThreadRef) => boolean;
  readonly loadTranscript: (threadRef: ScopedThreadRef) => ReturnType<RunSteps["loadTranscript"]>;
  readonly readNotes: (
    threadRef: ScopedThreadRef,
  ) => ReturnType<NonNullable<RunSteps["readNotes"]>>;
  readonly projectName: (threadRef: ScopedThreadRef) => string | null;
  /** False when this device cannot share files. */
  readonly share: (fileName: string, bytes: Uint8Array<ArrayBuffer>) => Promise<boolean>;
  readonly now: () => string;
}) {
  const { resolve } = deps;
  return async (threadRef: ScopedThreadRef): Promise<boolean> => {
    const result = await runThreadExport({
      environmentId: threadRef.environmentId,
      loadTranscript: () => deps.loadTranscript(threadRef),
      readNotes: deps.notesSupported(threadRef) ? () => deps.readNotes(threadRef) : null,
      projectName: () => deps.projectName(threadRef),
      exportedAt: deps.now,
      deliver: deps.share,
    });
    const title = resolve(msg("Could not export the thread"));
    if (result._tag === "Exported") {
      if (!result.value)
        deps.alert(title, resolve(msg("Sharing is not available on this device.")));
      return result.value;
    }
    // A too-large or missing thread says so; other steps fail for reasons the reader cannot act on.
    const reason = result.step === "transcript" ? errorDisplayMessage(result.error, resolve) : null;
    deps.alert(title, reason ?? resolve(FAILURE_DESCRIPTIONS[result.step]));
    return false;
  };
}
