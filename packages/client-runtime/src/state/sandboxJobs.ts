import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  isFinalSandboxState,
  type SandboxJob,
  type SandboxJobList,
  type SandboxJobState,
  type SandboxJobsSubscribeInput,
  type SandboxLogPage,
} from "@t3tools/contracts/sandboxJobs";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** What a phone still scrolls smoothly; the whole log stays at CCloud. */
const LOG_VIEW_MAX_CHARACTERS = 200_000;

export interface SandboxLogView {
  readonly text: string;
  readonly nextOffset: number;
  /** Something the job wrote is not in `text`. */
  readonly cut: boolean;
  readonly ended: boolean;
}

/** Joins pages. One that does not follow the last starts over, as after a reconnect. */
export function appendSandboxLog(
  view: SandboxLogView | null,
  page: SandboxLogPage,
): SandboxLogView {
  const follows = view !== null && page.offset === view.nextOffset;
  const joined = follows ? view.text + page.text : page.text;
  let start = Math.max(0, joined.length - LOG_VIEW_MAX_CHARACTERS);
  // Whole lines, unless one line is longer than the view.
  if (start > 0) start = joined.indexOf("\n", start) + 1 || start;
  return {
    text: joined.slice(start),
    nextOffset: page.nextOffset,
    cut: page.cut || start > 0 || (follows ? view.cut : page.offset > 0),
    ended: page.ended,
  };
}

/** Jobs a chat runs in CCloud sandboxes. Agents start them; people watch, open and cancel them. */
export function createSandboxJobsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    list: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:sandbox-jobs:live",
      tag: WS_METHODS.sandboxJobsSubscribe,
    }),
    /** Read only while it is shown, so a closed log costs nothing. */
    log: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:sandbox-jobs:log",
      tag: WS_METHODS.sandboxJobsFollowLog,
      idleTtlMs: 0,
      transform: (pages) =>
        pages.pipe(
          Stream.scan((): SandboxLogView | null => null, appendSandboxLog),
          Stream.filter((view) => view !== null),
        ),
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandbox-jobs:cancel",
      tag: WS_METHODS.sandboxJobsCancel,
    }),
    openFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandbox-jobs:open-file",
      tag: WS_METHODS.sandboxJobsOpenFile,
    }),
    openPreview: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandbox-jobs:open-preview",
      tag: WS_METHODS.sandboxJobsOpenPreview,
    }),
    closePreview: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandbox-jobs:close-preview",
      tag: WS_METHODS.sandboxJobsClosePreview,
    }),
  };
}

const NO_JOBS: ReadonlyArray<SandboxJob> = [];

/** A chat's jobs, newest first; none on a server that does not know them. */
export function createThreadSandboxJobsAtom<E>(input: {
  readonly label: string;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly list: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxJobsSubscribeInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<SandboxJobList, E>>;
}) {
  const family = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((threadId: ThreadId) =>
      Atom.make((get): ReadonlyArray<SandboxJob> => {
        const { sandboxJobs } =
          get(input.serverConfigValueAtom(environmentId))?.environment.capabilities ?? {};
        if (sandboxJobs !== true) return NO_JOBS;
        const list = get(input.list({ environmentId, input: { threadId } }));
        return AsyncResult.getOrElse(list, () => null)?.jobs ?? NO_JOBS;
      }).pipe(Atom.withLabel(`${input.label}:${environmentId}:${threadId}`)),
    ),
  );
  return (environmentId: EnvironmentId, threadId: ThreadId) => family(environmentId)(threadId);
}

export type SandboxJobTone = "active" | "passed" | "failed" | "neutral";

const STATE_LABELS: Record<SandboxJobState, string | Msg> = {
  saving: msg({ context: "CCloud job state" })`Sending`,
  queued: msg({ context: "CCloud job state" })`Waiting`,
  running: msg({ context: "CCloud job state" })`Running`,
  passed: msg({ context: "CCloud job state" })`Passed`,
  failed: msg({ context: "CCloud job state" })`Failed`,
  "timed-out": msg({ context: "CCloud job state" })`Timed out`,
  "out-of-memory": msg({ context: "CCloud job state" })`Out of memory`,
  "out-of-disk": msg({ context: "CCloud job state" })`Out of disk space`,
  cancelled: msg({ context: "CCloud job state" })`Cancelled`,
  "not-started": msg({ context: "CCloud job state" })`Not started`,
  "no-result": msg({ context: "CCloud job state" })`No result`,
  unknown: msg({ context: "CCloud job state" })`Unknown`,
};

/** How a row names a job's state. Only a real result is ever shown as passed or failed. */
export function sandboxJobStatus(job: SandboxJob): {
  readonly label: string | Msg;
  readonly tone: SandboxJobTone;
} {
  if (!isFinalSandboxState(job.state)) {
    const label = !job.reachable
      ? msg("CCloud not reachable")
      : job.cancelRequested
        ? msg({ context: "CCloud job state" })`Cancelling`
        : STATE_LABELS[job.state];
    return { label, tone: "active" };
  }
  const tone =
    job.state === "passed"
      ? "passed"
      : job.state === "failed" ||
          job.state === "timed-out" ||
          job.state === "out-of-memory" ||
          job.state === "out-of-disk"
        ? "failed"
        : "neutral";
  return { label: STATE_LABELS[job.state], tone };
}

export const canCancelSandboxJob = (job: SandboxJob) =>
  !isFinalSandboxState(job.state) && !job.cancelRequested;

/** CCloud could not show that a finished job's container is gone. The result still stands. */
export const sandboxCleanupUnconfirmed = (job: SandboxJob) =>
  isFinalSandboxState(job.state) && job.cleanup === "unconfirmed";
