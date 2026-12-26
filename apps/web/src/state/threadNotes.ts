import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { createThreadNotesEnvironmentAtoms } from "@t3tools/client-runtime/state/thread-notes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";

export const threadNotesEnvironment = createThreadNotesEnvironmentAtoms(connectionAtomRuntime);

/**
 * The pinned message ids of a thread, one per line. A string, so rows re-render when pins change
 * and not on every note edit.
 */
export const pinnedMessageIdsAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get) => {
    if (ref === null) return "";
    const snapshot = AsyncResult.getOrElse(
      get(
        threadNotesEnvironment.notes({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        }),
      ),
      () => null,
    );
    return snapshot?.pins.map((pin) => pin.messageId).join("\n") ?? "";
  }).pipe(Atom.withLabel(`web-pinned-message-ids:${threadKey}`));
});

/** Whether the thread's environment keeps notes and pins. */
export const threadNotesSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadNotes === true,
  ).pipe(Atom.withLabel(`web-thread-notes-supported:${environmentId}`)),
);
