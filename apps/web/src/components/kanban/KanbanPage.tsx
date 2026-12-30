import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { groupTodosByStatus, TODO_STATUS_LABELS } from "@t3tools/client-runtime/state/todos";
import { localDayOf } from "@t3tools/client-runtime/daily-recap";
import { TODOS_DONE_LISTED, type TodoStatus } from "@t3tools/contracts/todos";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type DragEvent, type ReactNode, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import {
  todosEnvironment,
  useEnvironmentTodos,
  useOpenTodo,
  useTodoEnvironmentIds,
} from "~/state/todos";
import { composerDraftPreview } from "~/lib/terminalContext";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { RelativeTime } from "../RelativeTime";
import { useDraftTerminalLabels, useSidebarDrafts } from "../sidebar/SidebarDraftBlock";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { TodoDialog, type TodoDialogTarget } from "../todos/TodoDialog";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { buildKanbanColumns, delegatedThreadKeys, withoutDelegatedThreads } from "./Kanban.logic";
import { TODO_DRAG_TYPE, TodoCard } from "./TodoCard";

type ProjectLookup = (environmentId: string, projectId: string) => EnvironmentProject | null;

function useProjectLookup(): ProjectLookup {
  const projects = useProjects();
  const byKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  return (environmentId, projectId) => byKey.get(`${environmentId}:${projectId}`) ?? null;
}

function threadActivityAt(thread: EnvironmentThreadShell): string {
  return thread.latestRun?.completedAt ?? thread.latestRun?.requestedAt ?? thread.updatedAt;
}

export interface KanbanSearch {
  /** Opens the editor for a new to-do, as the command palette does. */
  readonly new?: "todo";
}

/**
 * The board: to-dos the user keeps in columns they choose, beside threads placed by their state.
 * Unsent drafts sit in the backlog; a to-do's chat shows on its card, not as a card of its own.
 */
export function KanbanPage() {
  const gt = useGT();
  const now = `${useNowMinute()}:00.000Z`;
  const today = localDayOf(now);
  const threads = useVisibleThreadShells();
  const [doneLimit, setDoneLimit] = useState(TODOS_DONE_LISTED);
  const { todos, doneTotal, hasOlderDone } = useEnvironmentTodos(doneLimit);
  const todoColumns = groupTodosByStatus(todos);
  const delegated = delegatedThreadKeys(todos);
  const columns = buildKanbanColumns(withoutDelegatedThreads(threads, delegated), now);
  const drafts = useBoardDrafts().filter(
    (draft) => !delegated.has(`${draft.environmentId}:${draft.threadId}`),
  );
  const projectOf = useProjectLookup();
  const m = useMessages();
  const todosAvailable = useTodoEnvironmentIds().length > 0;
  const search = useSearch({ from: "/_chat/kanban" });
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<TodoDialogTarget | null>(null);
  const shownDialog: TodoDialogTarget | null =
    dialog ??
    (search.new === "todo" && todosAvailable ? { kind: "create", status: "backlog" } : null);
  const closeDialog = () => {
    setDialog(null);
    if (search.new !== undefined) void navigate({ to: "/kanban", search: {}, replace: true });
  };
  const openTodo = useOpenTodo();
  const moveTodo = useAtomCommand(todosEnvironment.update, "to-do move");

  const dropTarget = (status: TodoStatus) =>
    todosAvailable
      ? {
          onDragOver: (event: DragEvent) => {
            if (!event.dataTransfer.types.includes(TODO_DRAG_TYPE)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          },
          onDrop: (event: DragEvent) => {
            const [environmentId, id] = event.dataTransfer.getData(TODO_DRAG_TYPE).split("\n");
            const todo = todos.find(
              (candidate) => candidate.environmentId === environmentId && candidate.id === id,
            );
            if (todo === undefined || todo.status === status) return;
            event.preventDefault();
            void moveTodo({
              environmentId: todo.environmentId,
              input: { id: todo.id, status },
            });
          },
        }
      : {};

  const todoCards = (status: TodoStatus) =>
    todoColumns[status].map((todo) => (
      <TodoCard
        key={`${todo.environmentId}:${todo.id}`}
        todo={todo}
        project={todo.projectId === null ? null : projectOf(todo.environmentId, todo.projectId)}
        today={today}
        now={now}
        className={CARD_CLASS_NAME}
        onEdit={() =>
          void openTodo(todo).then((opened) => {
            if (opened !== null) setDialog({ kind: "edit", todo: opened });
          })
        }
      />
    ));
  const addTodo = (status: TodoStatus) =>
    todosAvailable ? () => setDialog({ kind: "create", status }) : undefined;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-workspace">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
            <T>Kanban</T>
          </h1>
          {todosAvailable ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setDialog({ kind: "create", status: "backlog" })}
            >
              <PlusIcon aria-hidden />
              <T>New to-do</T>
            </Button>
          ) : null}
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
          <KanbanColumn
            title={m(TODO_STATUS_LABELS.backlog)}
            count={todoColumns.backlog.length + drafts.length}
            onAdd={addTodo("backlog")}
            {...dropTarget("backlog")}
          >
            {todoCards("backlog")}
            {drafts.map((draft) => (
              <DraftCard
                key={draft.draftId}
                draft={draft}
                project={projectOf(draft.environmentId, draft.projectId)}
              />
            ))}
          </KanbanColumn>
          <KanbanColumn
            title={m(TODO_STATUS_LABELS.in_progress)}
            count={todoColumns.in_progress.length + columns.inProgress.length}
            onAdd={addTodo("in_progress")}
            {...dropTarget("in_progress")}
          >
            {todoCards("in_progress")}
            {columns.inProgress.map(({ thread, awaitingUser }) => (
              <ThreadCard
                key={`${thread.environmentId}:${thread.id}`}
                thread={thread}
                project={projectOf(thread.environmentId, thread.projectId)}
                status={
                  awaitingUser
                    ? { label: gt`Needs you`, tone: "attention" }
                    : { label: gt`Working`, tone: "working" }
                }
              />
            ))}
          </KanbanColumn>
          <KanbanColumn
            title={m(TODO_STATUS_LABELS.review)}
            count={todoColumns.review.length + columns.review.length}
            onAdd={addTodo("review")}
            {...dropTarget("review")}
          >
            {todoCards("review")}
            {columns.review.map((thread) => (
              <ThreadCard
                key={`${thread.environmentId}:${thread.id}`}
                thread={thread}
                project={projectOf(thread.environmentId, thread.projectId)}
                move="settle"
                {...(thread.latestRun?.status === "failed"
                  ? { status: { label: gt`Failed`, tone: "failed" as const } }
                  : {})}
              />
            ))}
          </KanbanColumn>
          <KanbanColumn
            title={m(TODO_STATUS_LABELS.done)}
            count={doneTotal + columns.doneCount}
            onAdd={addTodo("done")}
            {...dropTarget("done")}
          >
            {todoCards("done")}
            {hasOlderDone ? (
              <li className="list-none">
                <Button
                  size="xs"
                  variant="ghost"
                  className="w-full"
                  onClick={() => setDoneLimit((limit) => limit + TODOS_DONE_LISTED)}
                >
                  <T>Show older to-dos</T>
                </Button>
              </li>
            ) : null}
            {columns.done.map((thread) => (
              <ThreadCard
                key={`${thread.environmentId}:${thread.id}`}
                thread={thread}
                project={projectOf(thread.environmentId, thread.projectId)}
                move="unsettle"
              />
            ))}
          </KanbanColumn>
        </div>
      </div>
      {shownDialog !== null ? <TodoDialog target={shownDialog} onClose={closeDialog} /> : null}
    </SidebarInset>
  );
}

function KanbanColumn(props: {
  title: string;
  count: number;
  children: ReactNode;
  onAdd?: (() => void) | undefined;
  onDragOver?: (event: DragEvent) => void;
  onDrop?: (event: DragEvent) => void;
}) {
  const gt = useGT();
  return (
    <section
      className="flex w-72 min-w-64 shrink-0 flex-col rounded-xl bg-muted/70"
      onDragOver={props.onDragOver}
      onDrop={props.onDrop}
    >
      <h2 className="flex items-center gap-2 px-3 pt-3 pb-2 text-xs font-medium text-muted-foreground">
        {props.title}
        <span className="flex-1 font-normal tabular-nums">{props.count}</span>
        {props.onAdd ? (
          <Button
            size="icon-xs"
            variant="ghost"
            className="-my-1"
            aria-label={gt`Add a to-do to ${{ column: props.title }}`}
            onClick={props.onAdd}
          >
            <PlusIcon aria-hidden />
          </Button>
        ) : null}
      </h2>
      {props.count === 0 ? (
        <p className="px-3 pb-3 text-xs text-muted-foreground/70">
          <T>Nothing here</T>
        </p>
      ) : (
        <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
          {props.children}
        </ul>
      )}
    </section>
  );
}

function CardProject(props: { project: EnvironmentProject | null; trailing: ReactNode }) {
  const gt = useGT();
  return (
    <span className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {props.project ? (
        <ProjectFavicon project={props.project} className="size-3.5 shrink-0" />
      ) : null}
      <span className="min-w-0 flex-1 truncate">{props.project?.title ?? gt`Unknown project`}</span>
      <span className="shrink-0 tabular-nums">{props.trailing}</span>
    </span>
  );
}

const CARD_CLASS_NAME =
  "w-full rounded-lg border border-border/70 bg-card p-3 text-left shadow-xs outline-none hover:border-border focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

function ThreadCard(props: {
  thread: EnvironmentThreadShell;
  project: EnvironmentProject | null;
  status?: { label: string; tone: "attention" | "working" | "failed" };
  move?: "settle" | "unsettle";
}) {
  const { thread } = props;
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const { settleThread, unsettleThread } = useThreadActions();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const report = (result: AtomCommandResult<unknown, unknown>, title: string) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      }),
    );
  };
  const handleMove = async () => {
    if (props.move === "settle") report(await settleThread(threadRef), gt`Failed to finish thread`);
    else report(await unsettleThread(threadRef), gt`Failed to reopen thread`);
  };
  return (
    <li className="group/card relative list-none">
      <button
        type="button"
        className={CARD_CLASS_NAME}
        onClick={() => void navigate({ to: "/$environmentId/$threadId", params: threadRef })}
      >
        <span
          className={cn(
            "line-clamp-2 wrap-anywhere text-compact font-medium text-foreground",
            props.move && "pe-24",
          )}
        >
          {thread.title}
        </span>
        <CardProject
          project={props.project}
          trailing={<RelativeTime timestamp={threadActivityAt(thread)} />}
        />
        {props.status ? (
          <span
            className={cn(
              "mt-2 flex items-center gap-1.5 text-xs",
              props.status.tone === "attention"
                ? "text-warning-foreground"
                : props.status.tone === "failed"
                  ? "text-destructive-foreground"
                  : "text-muted-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full",
                props.status.tone === "attention"
                  ? "bg-warning"
                  : props.status.tone === "failed"
                    ? "bg-destructive"
                    : "bg-info",
              )}
            />
            {props.status.label}
          </span>
        ) : null}
      </button>
      {props.move ? (
        <span className="absolute top-2 end-2 opacity-0 group-hover/card:opacity-100 has-focus-visible:opacity-100 pointer-coarse:opacity-100">
          <Button size="xs" variant="ghost" onClick={() => void handleMove()}>
            {props.move === "settle" ? <T context="verb, thread action">Finish</T> : <T>Reopen</T>}
          </Button>
        </span>
      ) : null}
    </li>
  );
}

interface BoardDraft {
  readonly draftId: DraftId;
  readonly threadId: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly preview: string;
  readonly createdAt: string;
}

function useBoardDrafts(): readonly BoardDraft[] {
  const resolve = useMessages();
  const terminalLabels = useDraftTerminalLabels();
  const { draftIds } = useSidebarDrafts(null, null, terminalLabels);
  const sessions = useComposerDraftStore(
    useShallow((store) => draftIds.map((draftId) => store.draftThreadsByThreadKey[draftId])),
  );
  const composers = useComposerDraftStore(
    useShallow((store) => draftIds.map((draftId) => store.draftsByThreadKey[draftId])),
  );
  return draftIds.flatMap((draftId, index) => {
    const session = sessions[index];
    const composer = composers[index];
    if (!session) return [];
    return [
      {
        draftId,
        threadId: session.threadId,
        environmentId: session.environmentId,
        projectId: session.projectId,
        preview: composer ? composerDraftPreview(composer, resolve) : "",
        createdAt: session.createdAt,
      },
    ];
  });
}

function DraftCard(props: { draft: BoardDraft; project: EnvironmentProject | null }) {
  const navigate = useNavigate();
  return (
    <li className="list-none">
      <button
        type="button"
        className={CARD_CLASS_NAME}
        onClick={() =>
          void navigate({ to: "/draft/$draftId", params: { draftId: props.draft.draftId } })
        }
      >
        <span className="line-clamp-2 text-compact font-medium text-foreground">
          {props.draft.preview || <T>Untitled draft</T>}
        </span>
        <CardProject
          project={props.project}
          trailing={<RelativeTime timestamp={props.draft.createdAt} />}
        />
      </button>
    </li>
  );
}
