import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runThreadExport, type ThreadExportStep } from "@t3tools/client-runtime/thread-export";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

type RunSteps = Parameters<typeof runThreadExport<void>>[0];

const FAILURE_DESCRIPTIONS: Record<ThreadExportStep, string> = {
  transcript: msg("Try exporting the thread again."),
  notes: msg("The thread's notes could not be read. Try exporting again."),
  archive: msg("The ZIP could not be built. Try exporting again."),
  deliver: msg("The ZIP could not be downloaded. Try exporting again."),
};

export interface ThreadExportToasts {
  readonly add: (toast: { readonly type: "loading"; readonly title: string }) => string;
  readonly update: (
    id: string,
    toast: {
      readonly type: "success" | "error";
      readonly title: string;
      readonly description?: string;
    },
  ) => void;
}

/** The web export: one loading toast that always ends in success or a reason it failed. */
export function createThreadExport(deps: {
  readonly toasts: ThreadExportToasts;
  readonly resolve: MessageResolver;
  readonly notesSupported: (threadRef: ScopedThreadRef) => boolean;
  readonly loadTranscript: (threadRef: ScopedThreadRef) => ReturnType<RunSteps["loadTranscript"]>;
  readonly readNotes: (
    threadRef: ScopedThreadRef,
  ) => ReturnType<NonNullable<RunSteps["readNotes"]>>;
  readonly projectName: (threadRef: ScopedThreadRef) => string | null;
  readonly download: (fileName: string, bytes: Uint8Array<ArrayBuffer>) => void;
  readonly now: () => string;
}) {
  const { resolve, toasts } = deps;
  return async (threadRef: ScopedThreadRef): Promise<boolean> => {
    const toastId = toasts.add({ type: "loading", title: resolve(msg("Exporting thread…")) });
    const result = await runThreadExport({
      environmentId: threadRef.environmentId,
      loadTranscript: () => deps.loadTranscript(threadRef),
      readNotes: deps.notesSupported(threadRef) ? () => deps.readNotes(threadRef) : null,
      projectName: () => deps.projectName(threadRef),
      exportedAt: deps.now,
      deliver: async (fileName, bytes) => deps.download(fileName, bytes),
    });
    if (result._tag === "Exported") {
      toasts.update(toastId, { type: "success", title: resolve(msg("Thread exported")) });
      return true;
    }
    // A too-large or missing thread says so; other steps fail for reasons the reader cannot act on.
    const reason = result.step === "transcript" ? thrownErrorMessage(result.error, resolve) : null;
    toasts.update(toastId, {
      type: "error",
      title: resolve(msg("Could not export the thread")),
      description: reason ?? resolve(FAILURE_DESCRIPTIONS[result.step]),
    });
    return false;
  };
}
