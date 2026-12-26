import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useClientSettings } from "~/hooks/useSettings";
import { useProjectIconFallbacks } from "~/state/projects";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { openSideThreadLink, resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { readOrchestratorArrangement } from "~/state/orchestrators";
import { readThreadHasSubagent, readThreadShell, useProject } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";
import { ThreadHoverCardPopup } from "./ThreadHoverCard";
import { TaskStatusBadge, useThreadTaskStatus } from "./TaskStatusBadge";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const selectShell = (shell: EnvironmentThreadShell | null) => shell;
const selectNoShell = () => null;
const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;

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
  const threadRef = { environmentId, threadId };
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const shellTitle = useAtomValue(shellAtom, selectShellTitle);
  const shellProjectId = useAtomValue(shellAtom, selectShellProjectId);
  const lookup = useEnvironmentQuery(
    shellTitle === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shellProjectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title = shellTitle || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const status = useThreadTaskStatus(
    useAtomValue(shellAtom, props.live === true ? selectShell : selectNoShell),
  );
  const view = useOwnerWindow();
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
                  const shell = readThreadShell(threadRef);
                  if (shell?.lineage.sideChat !== true) {
                    const host = props.panelRef;
                    if (host?.environmentId !== environmentId) return;
                    const key = threadKey(threadRef);
                    const { ownerByThreadKey, ownedThreadTitleByKey } =
                      readOrchestratorArrangement();
                    if (
                      (shell?.lineage.relationshipToParent === "subagent" &&
                        shell.lineage.parentThreadId === host.threadId) ||
                      (ownedThreadTitleByKey.has(key) &&
                        ownerByThreadKey.get(key)?.threadId === host.threadId) ||
                      (shell === null && readThreadHasSubagent(host, threadId))
                    ) {
                      openSideThreadLink(event, host, threadRef);
                    }
                    return;
                  }
                  // A side chat opens as a tab beside its parent, not as its own page.
                  event.preventDefault();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      resolveThreadOpenRoute(threadRef, shell, view !== window),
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
              <ProjectFavicon
                project={project}
                fallbackProjects={iconFallbacks}
                className="size-[1em] self-center"
              />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel
              dir={textDirection(title)}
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
          threadRef={threadRef}
          title={title}
          project={project}
          iconFallbacks={iconFallbacks}
          unreadable={props.unreadable === true}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
