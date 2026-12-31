import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SandboxJobId, SandboxJobSummary } from "@t3tools/contracts/sandboxJobs";
import { sandboxJobStatus } from "@t3tools/client-runtime/state/sandbox-jobs";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useThreadSandboxJobs } from "../../state/sandboxJobs";
import { SandboxJobDialog } from "./SandboxJobDialog";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const PAGE_COUNT = 3;

const DOT_CLASS: Record<ReturnType<typeof sandboxJobStatus>["tone"], string> = {
  active: "bg-sky-500",
  passed: "bg-emerald-500",
  failed: "bg-destructive",
  neutral: "bg-muted-foreground/40",
};

/** Commands this chat ran in CCloud sandboxes. Hidden while there are none. */
export function ThreadSandboxJobsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const jobs = useThreadSandboxJobs(threadRef);
  const [visibleCount, setVisibleCount] = useState(PAGE_COUNT);
  const [openId, setOpenId] = useState<SandboxJobId | null>(null);
  if (jobs.length === 0) return null;
  const hiddenCount = Math.max(0, jobs.length - visibleCount);
  const openJob = jobs.find((job) => job.id === openId);

  return (
    <ThreadDetailsSection headingId="thread-details-sandbox-jobs-heading" title={gt`CCloud jobs`}>
      <ul className="m-0 list-none p-0">
        {jobs.slice(0, visibleCount).map((job) => (
          <li key={job.id}>
            <SandboxJobRow job={job} onOpen={() => setOpenId(job.id)} />
          </li>
        ))}
      </ul>
      {jobs.length > PAGE_COUNT ? (
        <ThreadDetailsControl
          variant="ghost"
          size="sm"
          part="row"
          tone="muted"
          onClick={() => setVisibleCount(hiddenCount > 0 ? visibleCount + PAGE_COUNT : PAGE_COUNT)}
        >
          {hiddenCount > 0 ? (
            <>
              <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
              <T>
                Show <Var>{Math.min(hiddenCount, PAGE_COUNT)}</Var> more
              </T>
            </>
          ) : (
            <>
              <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
              <T>Show less</T>
            </>
          )}
        </ThreadDetailsControl>
      ) : null}
      {openJob === undefined ? null : (
        <SandboxJobDialog threadRef={threadRef} summary={openJob} onClose={() => setOpenId(null)} />
      )}
    </ThreadDetailsSection>
  );
}

function SandboxJobRow({
  job,
  onOpen,
}: {
  readonly job: SandboxJobSummary;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const { label, tone } = sandboxJobStatus(job);
  return (
    <ThreadDetailsControl size="sm" variant="ghost" part="row" multiline onClick={onOpen}>
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
        <span className={cn("size-2 rounded-full", DOT_CLASS[tone])} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span dir="auto" className="truncate text-sm font-medium leading-4 text-foreground/85">
          {job.title}
        </span>
        <span className="truncate text-2xs font-normal leading-4 text-muted-foreground">
          {m(label)}
        </span>
      </span>
    </ThreadDetailsControl>
  );
}
