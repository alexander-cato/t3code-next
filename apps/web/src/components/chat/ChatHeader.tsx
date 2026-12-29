import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import { ChevronDownIcon, EllipsisIcon, GlobeIcon, LinkIcon, ListChecksIcon } from "lucide-react";
import {
  memo,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { flushSync } from "react-dom";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { useRightPanelStore } from "../../rightPanelStore";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { MiddleTruncate } from "../ui/middle-truncate";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { useProjects } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { useProjectIconFallbacks } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useClientSettings } from "../../hooks/useSettings";
import { GuestShareIndicator } from "./GuestShareControls";
import { ThreadTaskStageMenu } from "../orchestrator/TaskStage";
import { ThreadOrchestratorButton } from "../orchestrator/ThreadOrchestratorButton";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
} from "@t3tools/contracts/orchestrators";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  activeThreadLinkOrigin?: string | null | undefined;
  isServerThread: boolean;
  activeProject: EnvironmentProject | null;
  /** Where the thread came from: its parent, the thread it was forked from or that launched it. */
  originTitle: string | null;
  /** How it came from there, for the link's tooltip and accessible name. */
  originDescription: string | null;
  onOpenOrigin: () => void;
  /** The origin thread, for its own menu. Omitted when the thread came from a workflow run. */
  originThreadEnvironmentId?: EnvironmentId | undefined;
  originThreadId?: ThreadId | undefined;
  rightPanelOpen: boolean;
  projectTasksOpen?: boolean | undefined;
  /** Omitted where the project is a plain label: a thread pop-out starts no threads. */
  onNewThreadInProject?: (() => void) | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
  onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  accountControl?: ReactNode;
  cliAgentControl?: ReactNode;
}

function GlobalEnvironmentBreadcrumb({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const label = useEnvironmentIdentities().find(
    (item) => item.environmentId === environmentId,
  )?.label;
  if (!label) return null;
  return (
    <>
      <WorkspaceBreadcrumbItem className="max-w-56 min-w-5 shrink gap-1.5 font-normal @max-[17rem]/breadcrumb:max-w-[35%]">
        <GlobeIcon aria-hidden className="size-3.5 shrink-0" />
        <WorkspaceBreadcrumbText dir="auto" title={label}>
          {label}
        </WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator className="@max-[17rem]/breadcrumb:hidden" />
    </>
  );
}

function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle) return { action: "noop" };
  return { action: "commit", title: trimmed };
}

// Matches the header's icon buttons (32px) and keeps the focus ring off the glyphs.
const breadcrumbControlClass =
  "relative inline-flex min-h-8 min-w-0 max-w-full cursor-pointer items-center rounded-md px-1.5 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11";

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle: threadTitle,
  activeThreadLinkOrigin,
  isServerThread,
  activeProject,
  originTitle,
  originDescription,
  onOpenOrigin,
  originThreadEnvironmentId,
  originThreadId,
  rightPanelOpen,
  projectTasksOpen,
  onNewThreadInProject,
  onOpenProjectSettings,
  onFindInThread,
  accountControl,
  cliAgentControl,
}: ChatHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const isOrchestrator = isOrchestratorThreadId(activeThreadId);
  const isGlobal = isGlobalOrchestratorThreadId(activeThreadId);
  const activeThreadTitle = isGlobal
    ? gt`Global orchestrator`
    : isOrchestrator
      ? gt`Orchestrator`
      : threadTitle;
  const projects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(activeProject, projectGroupingSettings);
  const activeProjectName = activeProject
    ? (scratchProjectDefaultLabel(activeProject, m) ??
      resolveProjectDisplayTitle(activeProject, projects, projectGroupingSettings))
    : undefined;
  // "New thread in No project" names a place that is not one.
  const isUnnamedScratch =
    activeProject !== null && scratchProjectDefaultLabel(activeProject, m) !== null;
  const activeProjectCwd = isGlobal ? null : (activeProject?.workspaceRoot ?? null);
  const activeThreadRef = scopeThreadRef(activeThreadEnvironmentId, activeThreadId);
  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(activeThreadEnvironmentId));
  const originThreadRef =
    originThreadEnvironmentId !== undefined && originThreadId !== undefined
      ? scopeThreadRef(originThreadEnvironmentId, originThreadId)
      : null;
  const canShareOriginWithGuest = useAtomValue(
    canShareWithGuestAtom(originThreadEnvironmentId ?? activeThreadEnvironmentId),
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !canOperateThread)
  ) {
    setRenaming(null);
  }
  const renamingTitle =
    canOperateThread &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  const renameCommittedRef = useRef(false);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const startRename = () => {
    if (
      !isServerThread ||
      isOrchestrator ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  };
  const closeRename = () => {
    flushSync(() => setRenaming(null));
    titleButtonRef.current?.focus({ preventScroll: true });
  };
  const commitRename = (title: string) => {
    setRenaming(null);
    if (!readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)) return;
    const resolution = resolveRenameCommit({
      title,
      originalTitle: renamingTitle ?? activeThreadTitle,
    });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: activeThreadEnvironmentId,
      input: { threadId: activeThreadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Failed to rename thread`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        });
      }
    });
  };
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    onStartRename: startRename,
    onFind: onFindInThread,
    canShareWithGuest,
    shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command),
  });
  const { openMenu: openOriginMenu } = useThreadActionMenu({
    threadRef: originThreadRef,
    projectCwd: null,
    canShareWithGuest: canShareOriginWithGuest,
  });
  const handleOriginContextMenu = (event: ReactMouseEvent) => {
    // The header's own handler opens the current thread's menu.
    event.stopPropagation();
    if (originThreadRef === null) return;
    event.preventDefault();
    openOriginMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const openMenuFromTitle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isTrailingDoubleClick(event.detail)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openMenu({ x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event));
  };
  const handleTitleDoubleClick = (event: ReactMouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
    closeMenu();
    startRename();
  };
  const handleHeaderContextMenu = (event: ReactMouseEvent) => {
    if (renamingTitle !== null) return;
    if (!isServerThread && onOpenProjectSettings === undefined) return;
    event.preventDefault();
    if (!isServerThread) {
      const api = readLocalApi();
      if (!api) return;
      void api.contextMenu
        .show(
          [{ id: "project-settings", label: gt`Project settings`, icon: "settings" }],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        )
        .then((action) => {
          if (action === "project-settings") onOpenProjectSettings?.();
        });
      return;
    }
    openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      renameCommittedRef.current = true;
      commitRename(event.currentTarget.value);
      closeRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      closeRename();
    }
  };
  const projectLabel = activeProject ? (
    <>
      <ProjectFavicon
        project={activeProject}
        fallbackProjects={iconFallbacks}
        className="size-3.5"
      />
      <MiddleTruncate
        data-slot="workspace-breadcrumb-text"
        className="@max-[17rem]/breadcrumb:sr-only"
        value={activeProjectName ?? ""}
        showTitle={false}
        variant="cap-aligned"
      />
    </>
  ) : null;
  return (
    <div
      className={cn(
        "@container/chat-header flex min-w-0 flex-1 items-center gap-2",
        rightPanelOpen ? "pr-10" : "pr-24",
      )}
      onContextMenu={handleHeaderContextMenu}
    >
      <WorkspaceBreadcrumb
        ariaLabel={gt`Thread breadcrumb`}
        className={cn(
          "@container/breadcrumb flex-1 overflow-clip [overflow-clip-margin:4px] @max-[17rem]/breadcrumb:[&>ol]:gap-1",
          originTitle !== null ? "min-w-[min(14rem,75%)]" : "min-w-[min(12rem,60%)]",
        )}
      >
        {isGlobal ? (
          <GlobalEnvironmentBreadcrumb environmentId={activeThreadEnvironmentId} />
        ) : activeProject ? (
          <>
            <WorkspaceBreadcrumbItem className="max-w-56 min-w-8 shrink font-normal">
              {onNewThreadInProject === undefined ? (
                <SharedTooltipTrigger
                  render={
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-muted-foreground" />
                  }
                  label={activeProjectName}
                >
                  {projectLabel}
                </SharedTooltipTrigger>
              ) : (
                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={
                        isUnnamedScratch
                          ? gt`New chat`
                          : gt`New thread in ${{ project: activeProjectName }}`
                      }
                      onClick={onNewThreadInProject}
                      className={cn(
                        breadcrumbControlClass,
                        "gap-1.5 text-muted-foreground hover:text-foreground",
                      )}
                      data-abandons-rename
                    />
                  }
                  label={
                    isUnnamedScratch ? (
                      gt`New chat`
                    ) : (
                      <T>
                        New thread in <Var>{activeProjectName}</Var>
                      </T>
                    )
                  }
                >
                  {projectLabel}
                </SharedTooltipTrigger>
              )}
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className="@max-[17rem]/breadcrumb:hidden">
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        {originTitle !== null ? (
          <>
            <WorkspaceBreadcrumbItem className="max-w-48 min-w-8 shrink font-normal">
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={originDescription ?? originTitle}
                    onClick={onOpenOrigin}
                    onContextMenu={handleOriginContextMenu}
                    className={cn(
                      breadcrumbControlClass,
                      "text-muted-foreground hover:text-foreground",
                    )}
                    data-abandons-rename
                  />
                }
                label={originDescription ?? originTitle}
              >
                <EllipsisIcon aria-hidden className="size-3.5 @min-[17rem]/breadcrumb:hidden" />
                <WorkspaceBreadcrumbText
                  aria-hidden
                  dir={textDirection(originTitle)}
                  className="@max-[17rem]/breadcrumb:hidden"
                >
                  {originTitle}
                </WorkspaceBreadcrumbText>
              </SharedTooltipTrigger>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className="@max-[17rem]/breadcrumb:hidden">
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        <WorkspaceBreadcrumbItem
          current
          className="@container/current min-w-0 flex-1 gap-2 font-semibold @min-[17rem]/breadcrumb:min-w-32"
        >
          {renamingTitle !== null ? (
            <input
              autoFocus
              dir="auto"
              aria-label={gt`Thread title`}
              className="min-h-8 min-w-0 flex-1 rounded-md bg-transparent px-1.5 text-sm font-semibold text-foreground outline-none ring-1 ring-inset ring-ring/50 focus-visible:ring-2 focus-visible:ring-ring"
              defaultValue={renamingTitle}
              onBlur={(event) => {
                if (renameCommittedRef.current) return;
                // Leaving by a breadcrumb button abandons an unfinished title; every other blur saves it.
                if (
                  event.relatedTarget instanceof HTMLElement &&
                  event.relatedTarget.closest("[data-abandons-rename]")
                ) {
                  setRenaming(null);
                  return;
                }
                commitRename(event.currentTarget.value);
              }}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={handleRenameKeyDown}
            />
          ) : isServerThread ? (
            <SharedTooltipTrigger
              render={
                <button
                  ref={titleButtonRef}
                  type="button"
                  aria-label={gt`Thread actions for ${{ title: activeThreadTitle }}`}
                  aria-haspopup="menu"
                  onKeyDown={(event) => {
                    if (event.repeat && event.key === "Enter") event.preventDefault();
                  }}
                  onClick={openMenuFromTitle}
                  onDoubleClick={canOperateThread ? handleTitleDoubleClick : undefined}
                  className={cn(breadcrumbControlClass, "group/thread-title gap-1.5")}
                />
              }
              label={<div dir={textDirection(activeThreadTitle)}>{activeThreadTitle}</div>}
            >
              <h2 className="min-w-0 overflow-hidden" dir={textDirection(activeThreadTitle)}>
                <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
              </h2>
              <ChevronDownIcon
                aria-hidden
                data-thread-title-chevron
                className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100"
              />
            </SharedTooltipTrigger>
          ) : (
            <SharedTooltipTrigger
              render={
                <h2
                  aria-label={activeThreadTitle}
                  className="flex min-h-8 min-w-0 flex-1 items-center px-1.5"
                  dir={textDirection(activeThreadTitle)}
                />
              }
              label={<div dir={textDirection(activeThreadTitle)}>{activeThreadTitle}</div>}
            >
              <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
            </SharedTooltipTrigger>
          )}
          {renamingTitle === null && activeThreadLinkOrigin ? (
            <SharedTooltipTrigger
              render={
                <Badge
                  variant="info"
                  size="sm"
                  className="max-w-[min(40%,12rem)] @max-[7rem]/current:sr-only"
                />
              }
              label={
                <>
                  <T>
                    Started by an agent on <Var>{activeThreadLinkOrigin}</Var> through a linked
                    environment.
                  </T>
                </>
              }
            >
              <LinkIcon aria-hidden className="@min-[14rem]/current:hidden" />
              <span className="truncate @max-[14rem]/current:sr-only">
                <T>
                  From <Var>{activeThreadLinkOrigin}</Var>
                </T>
              </span>
            </SharedTooltipTrigger>
          ) : null}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      <ScrollArea
        radius="none"
        hideScrollbars
        scrollFade
        scrollFadePadding={false}
        focusRing={false}
        data-drag-region-clipped-no-drag=""
        className="h-10 w-auto min-w-0 has-[[data-chat-header-actions]:empty]:hidden pointer-coarse:h-11"
      >
        <div
          data-chat-header-actions=""
          className="flex h-full w-max items-center gap-1"
          // Browsers leave a partly clipped control as it is when Tab reaches it.
          onFocus={({ currentTarget, target }) => {
            if (currentTarget.contains(target) && target.matches(":focus-visible")) {
              target.scrollIntoView({ block: "nearest", inline: "nearest" });
            }
          }}
        >
          {isServerThread ? (
            <GuestShareIndicator
              threadRef={activeThreadRef}
              canOperate={canOperateThread}
              titleButtonRef={titleButtonRef}
            />
          ) : null}
          {isServerThread && !isOrchestrator ? (
            <ThreadTaskStageMenu threadRef={activeThreadRef} />
          ) : null}
          {projectTasksOpen !== undefined ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant={projectTasksOpen ? "secondary" : "ghost-muted"}
                  aria-pressed={projectTasksOpen}
                  aria-label={gt({ context: "current orchestrator tasks" })`Work`}
                  onClick={() =>
                    useRightPanelStore.getState().toggle(activeThreadRef, "project-tasks")
                  }
                />
              }
              label={gt({ context: "current orchestrator tasks" })`Work`}
            >
              <ListChecksIcon aria-hidden />
              <span className="hidden @min-[38rem]/chat-header:inline">{gt({
                context: "current orchestrator tasks",
              })`Work`}</span>
            </SharedTooltipTrigger>
          ) : null}
          {isServerThread && !isOrchestrator && activeProject && !activeProject.isScratch ? (
            <ThreadOrchestratorButton
              threadRef={activeThreadRef}
              projectRef={scopeProjectRef(activeProject.environmentId, activeProject.id)}
            />
          ) : null}
          {cliAgentControl}
          {accountControl}
        </div>
      </ScrollArea>
    </div>
  );
});
