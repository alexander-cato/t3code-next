import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadContextRecord, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { openSideThreadLink, resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { buildThreadRouteParams } from "~/threadRoutes";
import { readOrchestratorArrangement } from "~/state/orchestrators";
import { readThreadHasSubagent, useProject, useQuietThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";
import { ThreadHoverCardPopup } from "./ThreadHoverCard";
import { TaskStatusBadge, useThreadTaskStatus } from "./TaskStatusBadge";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  panelRef?: ScopedThreadRef | null;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  unreadable?: boolean;
  /** Show the thread's live status, as a task chip in a message. */
  live?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const shell = useQuietThreadShell({ environmentId, threadId });
  const lookup = useEnvironmentQuery(
    shell === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shell?.projectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const title = shell?.title?.trim() || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const status = useThreadTaskStatus(props.live === true ? shell : null);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            {...(props.unreadable ? { state: "invalid" as const } : {})}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                onClick={(event) => {
                  if (event.button !== 0) return;
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  if (shell?.lineage.sideChat !== true) {
                    const ref = { environmentId, threadId };
                    const host = props.panelRef;
                    if (host?.environmentId !== environmentId) return;
                    const key = threadKey(ref);
                    const { ownerByThreadKey, ownedThreadTitleByKey } =
                      readOrchestratorArrangement();
                    if (
                      (shell?.lineage.relationshipToParent === "subagent" &&
                        shell.lineage.parentThreadId === host.threadId) ||
                      (ownedThreadTitleByKey.has(key) &&
                        ownerByThreadKey.get(key)?.threadId === host.threadId) ||
                      (shell === null && readThreadHasSubagent(host, threadId))
                    ) {
                      openSideThreadLink(event, host, ref);
                    }
                    return;
                  }
                  // A side chat opens as a tab beside its parent, not as its own page.
                  event.preventDefault();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      resolveThreadOpenRoute({ environmentId, threadId }, shell),
                    ),
                  });
                }}
                draggable={false}
              />
            }
            aria-label={
              status === null
                ? gt`Thread, ${{ title }}`
                : gt`Thread, ${{ title }}, ${{ status: [status.label, status.stage?.label].filter(Boolean).join(", ") }}`
            }
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            {project ? (
              <ProjectFavicon project={project} className="size-[1em] self-center" />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel
              className={status?.quiet ? "font-normal text-muted-foreground" : undefined}
            >
              {title}
            </ContextChipLabel>
            {status === null ? null : (
              <TaskStatusBadge
                status={status}
                stage={status.stage}
                decorative
                size="inline"
                className="ms-[0.35em] self-baseline"
              />
            )}
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <ThreadChipHoverCard
          title={title}
          project={project}
          shell={shell}
          unreadable={props.unreadable === true}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
