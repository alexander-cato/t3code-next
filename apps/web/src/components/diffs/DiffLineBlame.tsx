import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { PinIcon } from "lucide-react";
import { type MouseEvent, useSyncExternalStore } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { blameForLine, type DiffBlameLineStore } from "./diffBlame.logic";

interface DiffLineBlameProps {
  readonly store: DiffBlameLineStore;
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  /** The revision each side is blamed at: undefined is the working tree, null has no blame. */
  readonly revisions: {
    readonly additions: string | null | undefined;
    readonly deletions: string | null | undefined;
  };
  readonly commitUrl: (sha: string) => string | null;
  readonly onOpenCommitUrl: (event: MouseEvent<HTMLElement>, url: string) => void;
}

/** Who last changed the hovered or clicked line, read one file at a time and only when asked. */
export function DiffLineBlame({
  store,
  environmentId,
  cwd,
  revisions,
  commitUrl,
  onOpenCommitUrl,
}: DiffLineBlameProps) {
  const gt = useGT();
  const messages = useMessages();
  const line = useSyncExternalStore(store.subscribe, store.get, store.get);
  const pinned = useSyncExternalStore(store.subscribe, store.isPinned, store.isPinned);
  const revision = line === null ? null : revisions[line.side];
  const blame = useEnvironmentQuery(
    line !== null && revision !== null && environmentId !== null && cwd !== null
      ? reviewEnvironment.blame({
          environmentId,
          input: {
            cwd,
            path: line.path,
            ...(revision === undefined ? {} : { rev: revision }),
          },
        })
      : null,
    messages,
  );
  const result =
    line !== null && blame.data !== null ? blameForLine(blame.data, line.lineNumber) : null;

  let body;
  if (line === null) {
    body = (
      <span className="truncate text-muted-foreground/70">
        <T>Hover a line to see who last changed it. Click to keep it.</T>
      </span>
    );
  } else if (revision === null) {
    body = <span className="truncate">{gt`No history for this line.`}</span>;
  } else if (blame.error !== null) {
    body = <span className="truncate text-error/80">{blame.error}</span>;
  } else if (result === null) {
    body = <span className="truncate">{gt`Loading blame...`}</span>;
  } else if (
    result.kind === "uncommitted" ||
    // Git has no history for an untracked file, so its working copy blames to nothing.
    (revision === undefined && blame.data?.ranges.length === 0 && !blame.data.truncated)
  ) {
    body = <span className="truncate">{gt`Not committed yet`}</span>;
  } else if (result.kind === "unknown") {
    body = <span className="truncate">{gt`No history for this line.`}</span>;
  } else {
    const { commit } = result;
    const url = commitUrl(commit.sha);
    const shortSha = commit.sha.slice(0, 7);
    body = (
      <>
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 font-mono underline underline-offset-4"
            onClick={(event) => onOpenCommitUrl(event, url)}
          >
            {shortSha}
          </a>
        ) : (
          <span className="shrink-0 font-mono">{shortSha}</span>
        )}
        <span className="max-w-40 shrink-0 truncate text-foreground/80">{commit.author}</span>
        <span className="shrink-0 tabular-nums">
          {formatRelativeTimeLabel(commit.authoredAt, messages)}
        </span>
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate" />}
          label={commit.summary}
          className="max-w-96"
        >
          {commit.summary}
        </SharedTooltipTrigger>
      </>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-diff-line-blame
      className="flex h-7 shrink-0 items-center gap-2 border-t border-border/70 bg-muted/40 px-3 text-2xs text-muted-foreground"
    >
      {line !== null ? (
        <span className="flex shrink-0 items-center gap-1 tabular-nums">
          {pinned ? <PinIcon aria-label={gt`Pinned`} className="size-3" /> : null}
          {gt`Line ${{ line: line.lineNumber }}`}
        </span>
      ) : null}
      {body}
    </div>
  );
}
