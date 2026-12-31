import { useAtomValue } from "@effect/atom-react";
import {
  createSandboxJobsEnvironmentAtoms,
  createThreadSandboxJobsAtom,
} from "@t3tools/client-runtime/state/sandbox-jobs";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SandboxJobSummary } from "@t3tools/contracts/sandboxJobs";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { serverEnvironment } from "./server.ts";

export const sandboxJobsEnvironment = createSandboxJobsEnvironmentAtoms(connectionAtomRuntime);

const threadSandboxJobsAtom = createThreadSandboxJobsAtom({
  label: "mobile-nitro",
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  list: sandboxJobsEnvironment.list,
});

const NO_THREAD_ATOM = Atom.make((): ReadonlyArray<SandboxJobSummary> => []);

/** The chat's CCloud jobs, newest first. */
export const useThreadSandboxJobs = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(
    threadRef === null
      ? NO_THREAD_ATOM
      : threadSandboxJobsAtom(threadRef.environmentId, threadRef.threadId),
  );
