import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  isFinalSandboxState,
  type SandboxJob,
  type SandboxJobList,
  type SandboxJobState,
  type SandboxJobSummary,
  type SandboxJobsSubscribeInput,
  type SandboxLogPage,
} from "@t3tools/contracts/sandboxJobs";
import type { ServerConfig } from "@t3tools/contracts/server";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import { type M, msg, type Msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** What a dialog still scrolls smoothly; the whole log stays at CCloud. */
const LOG_VIEW_MAX_CHARACTERS = 200_000;
/** One endless line cannot fill a phone's memory with glyphs. */
const LOG_TAIL_MAX_CHARACTERS = 20_000;

export interface SandboxLogView {
  readonly text: string;
  readonly nextOffset: number;
  /** Something the job wrote is not in `text`. */
  readonly cut: boolean;
  readonly ended: boolean;
}

/** Joins pages. One that does not follow the last starts over, as after a reconnect. */
function appendSandboxLog(view: SandboxLogView | null, page: SandboxLogPage): SandboxLogView {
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

/** The last `lines` lines, for a phone: it lays out the whole text again with every page. */
export function sandboxLogTail(view: SandboxLogView, lines: number) {
  let cut = view.text.endsWith("\n") ? view.text.length - 1 : view.text.length;
  for (let line = 0; line < lines && cut >= 0; line += 1) {
    cut = cut === 0 ? -1 : view.text.lastIndexOf("\n", cut - 1);
  }
  const text = view.text
    .slice(cut + 1)
    .trimEnd()
    .replaceAll("\t", "    ");
  return { text: text.slice(-LOG_TAIL_MAX_CHARACTERS), clipped: view.cut || cut >= 0 };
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
    /** One job with its files, read only while it is open. */
    job: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:sandbox-jobs:job",
      tag: WS_METHODS.sandboxJobsFollow,
      idleTtlMs: 0,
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

const NO_JOBS: ReadonlyArray<SandboxJobSummary> = [];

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
      Atom.make((get): ReadonlyArray<SandboxJobSummary> => {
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
export function sandboxJobStatus(
  job: Pick<SandboxJob, "state" | "reachable" | "cancelRequested">,
): {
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

export const canCancelSandboxJob = (job: Pick<SandboxJob, "state" | "cancelRequested">) =>
  !isFinalSandboxState(job.state) && !job.cancelRequested;

/** CCloud could not show that a finished job's container is gone. The result still stands. */
export const sandboxCleanupUnconfirmed = (job: Pick<SandboxJob, "state" | "cleanup">) =>
  isFinalSandboxState(job.state) && job.cleanup === "unconfirmed";

export const isActiveSandboxJob = (job: Pick<SandboxJob, "state">) =>
  !isFinalSandboxState(job.state);

const PATHS_NAMED = 8;

export interface SandboxJobFact {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

/** What a job's details list under its state, in reading order. */
export function sandboxJobFacts(job: SandboxJob, m: M): ReadonlyArray<SandboxJobFact> {
  const facts: SandboxJobFact[] = [];
  const add = (id: string, label: string, value: string) => facts.push({ id, label, value });
  const paths = (all: ReadonlyArray<string>, total = all.length) => {
    const names = all.slice(0, PATHS_NAMED).join(", ");
    const count = total - PATHS_NAMED;
    return count > 0 ? m(msg`${{ names }} and ${{ count }} more`) : names;
  };

  if (job.startedAt !== null && job.endedAt !== null) {
    add(
      "duration",
      m(msg({ context: "how long a CCloud job took" })`Time`),
      formatDuration(Date.parse(job.endedAt) - Date.parse(job.startedAt), m),
    );
  }
  if (job.exitCode !== null) add("exit", m(msg("Exit code")), String(job.exitCode));
  if (job.queuePosition !== null) {
    add(
      "queue",
      m(msg({ context: "a CCloud job's place in line" })`Place in queue`),
      String(job.queuePosition),
    );
  }
  const commit = job.source.baseCommit.slice(0, 10);
  add(
    "source",
    m(msg({ context: "the files a CCloud job ran on" })`Files`),
    m(
      job.source.edited
        ? msg`${{ count: job.source.fileCount }} from commit ${{ commit }}, with your edits`
        : msg`${{ count: job.source.fileCount }} from commit ${{ commit }}`,
    ),
  );
  if (job.source.newFiles.length > 0) {
    add("new-files", m(msg("New files sent")), paths(job.source.newFiles, job.source.newFileCount));
  }
  if (job.source.leftOut.length > 0) {
    add("left-out", m(msg("Not sent")), paths(job.source.leftOut, job.source.leftOutCount));
  }
  const { cpus, memoryMiB, diskMiB, runMinutes } = job.limits;
  const gigabytes = (mebibytes: number) => Math.round((mebibytes / 1024) * 10) / 10;
  add(
    "limits",
    m(msg({ context: "what a CCloud job may use" })`Limits`),
    m(
      msg`${{ cpus }} CPU, ${{ memory: gigabytes(memoryMiB) }} GB memory, ${{ disk: gigabytes(diskMiB) }} GB disk, ${{ minutes: runMinutes }} min`,
    ),
  );
  if (job.missingFiles.length > 0) {
    add(
      "missing-files",
      m(msg("Files not returned")),
      paths(job.missingFiles, job.missingFileCount),
    );
  }
  return facts;
}
