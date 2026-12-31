import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  canCancelSandboxJob,
  sandboxCleanupUnconfirmed,
  sandboxJobFacts,
  sandboxJobStatus,
} from "@t3tools/client-runtime/state/sandbox-jobs";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  SandboxFile,
  SandboxJob,
  SandboxJobId,
  SandboxJobSummary,
} from "@t3tools/contracts/sandboxJobs";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { T, useGT, useMessages, Var } from "gt-react";
import { FileIcon, GlobeIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxJobsEnvironment } from "../../state/sandboxJobs";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";

const FOLLOW_SLACK_PX = 8;

/** One CCloud job: its state, log, files and preview. Its log is read only while this is open. */
export function SandboxJobDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly summary: SandboxJobSummary;
  readonly onClose: () => void;
}) {
  const { summary, threadRef, onClose } = props;
  const { environmentId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const canOperate = useAtomValue(sandboxJobsEnvironment.cancel.permissionAtom(environmentId));
  const canOpenPreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const cancel = useAtomCommand(sandboxJobsEnvironment.cancel, { reportFailure: false });
  const openFile = useAtomCommand(sandboxJobsEnvironment.openFile, { reportFailure: false });
  const openPreview = useAtomCommand(sandboxJobsEnvironment.openPreview, { reportFailure: false });
  const closePreview = useAtomCommand(sandboxJobsEnvironment.closePreview, {
    reportFailure: false,
  });
  const openBrowser = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  /** Runs one action at a time and says why it failed. */
  const act = async <A, E>(title: string, run: () => Promise<AtomCommandResult<A, E>>) => {
    if (busy) return null;
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: thrownErrorMessage(error, m) ?? String(error),
        }),
      );
    }
    return null;
  };

  const input = { id: summary.id };
  const showFile = async (file: SandboxFile) => {
    const opened = await act(gt`Could not open the file`, () =>
      openFile({ environmentId, input: { ...input, path: file.path } }),
    );
    if (opened === null) return;
    onClose();
    openFileLinkFromChat(threadRef, opened.path, undefined);
  };
  const showPreview = async () => {
    const title = gt`Unable to open preview`;
    const opened = await act(title, () => openPreview({ environmentId, input }));
    if (opened === null) return;
    const shown = await act(title, () =>
      openDiscoveredPort({ threadRef, port: opened, openPreview: openBrowser }),
    );
    if (shown !== null) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <bdi>{summary.title}</bdi>
          </DialogTitle>
          <DialogDescription>
            {m(sandboxJobStatus(summary).label)}
            {summary.reason === null ? null : (
              <>
                {" · "}
                <bdi>{summary.reason}</bdi>
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <SandboxJobDetails
              threadRef={threadRef}
              id={summary.id}
              busy={busy}
              onOpenFile={(file) => void showFile(file)}
            />
            {sandboxCleanupUnconfirmed(summary) ? (
              <p className="text-xs text-muted-foreground">
                <T>CCloud could not confirm that this job&apos;s container is gone.</T>
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          {canOperate && canCancelSandboxJob(summary) ? (
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy}
              onClick={() =>
                void act(gt`Could not cancel the job`, () => cancel({ environmentId, input }))
              }
            >
              <T>Cancel job</T>
            </Button>
          ) : null}
          {canOperate && summary.previewOpen ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void act(gt`Could not close the preview`, () =>
                    closePreview({ environmentId, input }),
                  )
                }
              >
                <T>Close preview</T>
              </Button>
              {canOpenPreview ? (
                <Button size="sm" disabled={busy} onClick={() => void showPreview()}>
                  <GlobeIcon aria-hidden />
                  <T>Open preview</T>
                </Button>
              ) : null}
            </>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** What only the open job reads: its command, log, files and facts. */
function SandboxJobDetails(props: {
  readonly threadRef: ScopedThreadRef;
  readonly id: SandboxJobId;
  readonly busy: boolean;
  readonly onOpenFile: (file: SandboxFile) => void;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const m = useMessages();
  const { data: job, error } = useEnvironmentQuery(
    sandboxJobsEnvironment.job({
      environmentId: threadRef.environmentId,
      input: { id: props.id },
    }),
  );
  if (job === null) {
    return <p className="text-xs text-muted-foreground">{error ?? <T>Loading job…</T>}</p>;
  }
  return (
    <>
      <pre
        dir="ltr"
        className="m-0 max-h-32 overflow-auto rounded-lg bg-muted/50 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
      >
        {job.command}
      </pre>
      <SandboxJobLog threadRef={threadRef} job={job} />
      {job.files.length > 0 ? (
        <section aria-label={gt`Returned files`} className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T>Returned files</T>
          </h3>
          <ul className="m-0 list-none p-0">
            {job.files.map((file) => (
              <li key={file.id}>
                <Button
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start"
                  disabled={props.busy}
                  onClick={() => props.onOpenFile(file)}
                >
                  <FileIcon aria-hidden />
                  <bdi dir="ltr" className="min-w-0 truncate">
                    {file.path}
                  </bdi>
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                    {formatBytes(file.bytes)}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        {sandboxJobFacts(job, m).map(({ id, label, value }) => (
          <div key={id} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="m-0 min-w-0 wrap-anywhere">
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function SandboxJobLog(props: { readonly threadRef: ScopedThreadRef; readonly job: SandboxJob }) {
  const { threadRef, job } = props;
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    job.startedAt === null
      ? null
      : sandboxJobsEnvironment.log({
          environmentId: threadRef.environmentId,
          input: { id: job.id },
        }),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the log scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });
  if (job.startedAt === null) return null;
  if (data === null || data.text === "") {
    return (
      <p className="text-xs text-muted-foreground">
        {error ? (
          <T>
            Couldn&apos;t load the log: <Var>{error}</Var>
          </T>
        ) : data === null ? (
          <T>Loading log…</T>
        ) : data.ended ? (
          <T>No output.</T>
        ) : (
          <T>No output yet.</T>
        )}
      </p>
    );
  }
  return (
    <div
      ref={scrollRef}
      role="log"
      aria-label={gt`Job log`}
      // Scrollable by keyboard.
      tabIndex={0}
      dir="ltr"
      onScroll={(event) => {
        const element = event.currentTarget;
        followRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
      }}
      className="max-h-80 overflow-auto rounded-lg border px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
    >
      {data.cut ? (
        <div className="text-muted-foreground italic">
          <T>Earlier output not shown</T>
        </div>
      ) : null}
      {data.text}
    </div>
  );
}
