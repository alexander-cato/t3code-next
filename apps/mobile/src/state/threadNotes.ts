import { createThreadNotesEnvironmentAtoms } from "@t3tools/client-runtime/state/thread-notes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";

export const threadNotesEnvironment = createThreadNotesEnvironmentAtoms(connectionAtomRuntime);

/** Whether the thread's environment keeps notes, pins and recaps. */
export const threadNotesSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadNotes === true,
  ).pipe(Atom.withLabel(`mobile:thread-notes-supported:${environmentId}`)),
);
