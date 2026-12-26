import { InboxAnswers } from "../orchestrator/NextActions";
import { useAtomValue } from "@effect/atom-react";
import { buildDailyRecap, localDayOf } from "@t3tools/client-runtime/daily-recap";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { orchestratorInbox } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentTodo,
  formatTodoDay,
  type OpenedTodo,
  todoDueState,
} from "@t3tools/client-runtime/state/todos";
import { renderWikiLinks, resolveWikiLink } from "@t3tools/client-runtime/wiki-links";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { DailyRecap } from "@t3tools/contracts/threadNotes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isGlobalOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, GlobeIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useOpenOrchestrator } from "~/hooks/useOpenOrchestrator";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { useGlobalOrchestrators } from "~/state/orchestrators";
import { useEnvironmentQuery } from "~/state/query";
import { threadNotesEnvironment } from "~/state/threadNotes";
import { todosEnvironment, useEnvironmentTodos, useOpenTodo } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTime } from "../RelativeTime";
import { TodoDialog } from "../todos/TodoDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

export interface InboxSearch {
  readonly tab?: "recaps";
}

/** Work that needs a look across every connected environment, and the daily recaps saved there. */
export function InboxPage() {
  const search = useSearch({ from: "/_chat/inbox" });
  const navigate = useNavigate();
  const gt = useGT();
  const tab = search.tab ?? "work";
  const selectTab = (next: "work" | "recaps") =>
    void navigate({ to: "/inbox", search: next === "recaps" ? { tab: "recaps" } : {} });

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-workspace">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
            <T>Inbox</T>
          </h1>
          <div role="tablist" aria-label={gt`Inbox views`} className="flex items-center gap-1">
            <Button
              role="tab"
              size="xs"
              variant="ghost"
              aria-selected={tab === "work"}
              data-pressed={tab === "work" ? "" : undefined}
              onClick={() => selectTab("work")}
            >
              <T>Work</T>
            </Button>
            <Button
              role="tab"
              size="xs"
              variant="ghost"
              aria-selected={tab === "recaps"}
              data-pressed={tab === "recaps" ? "" : undefined}
              onClick={() => selectTab("recaps")}
            >
              <T>Recaps</T>
            </Button>
          </div>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-4">
            {tab === "work" ? (
              <>
                <GlobalWorkLinks />
                <InboxWork />
              </>
            ) : (
              <InboxRecaps />
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function GlobalWorkLinks() {
  const gt = useGT();
  const globals = useGlobalOrchestrators();
  const open = useOpenOrchestrator();
  if (globals.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {globals.map(({ ref, environmentLabel }) => (
        <Button
          key={ref.environmentId}
          variant="outline"
          size="xs"
          onClick={() => void open(ref, "global", "work")}
        >
          <GlobeIcon aria-hidden />
          <span className="truncate">
            {gt`Global orchestrator`} · {environmentLabel}
          </span>
        </Button>
      ))}
    </div>
  );
}

function useProjectName() {
  const projects = useProjects();
  const gt = useGT();
  return (thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">) =>
    projects.find(
      (project) =>
        project.environmentId === thread.environmentId && project.id === thread.projectId,
    )?.title ?? gt`Unknown project`;
}

/** The minute clock as a full UTC time; the tick itself drops seconds and the zone. */
function useNowIso() {
  return `${useNowMinute()}:00.000Z`;
}

function InboxWork() {
  const gt = useGT();
  const now = useNowIso();
  const { environments } = useEnvironments();
  const writers = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  const readers = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const requests = orchestratorInbox(
    useQuietThreadShells().filter((thread) => readers.has(thread.environmentId)),
    now,
    writers,
  );
  const today = localDayOf(now);
  const due = useEnvironmentTodos().todos.filter((todo) => todoDueState(todo, today) !== null);
  if (requests.length === 0 && due.length === 0)
    return (
      <p className="py-12 text-center text-sm text-muted-foreground">
        {gt`Nothing needs you right now.`}
      </p>
    );
  return (
    <>
      <InboxSection title={gt`Waiting on you`} threads={requests} />
      <InboxDueTodos todos={due} today={today} />
    </>
  );
}

function CompleteTodoCheckbox({ todo }: { readonly todo: EnvironmentTodo }) {
  const gt = useGT();
  const canWrite = useAtomValue(todosEnvironment.update.permissionAtom(todo.environmentId));
  const complete = useAtomCommand(todosEnvironment.update, "to-do complete");
  return (
    <Checkbox
      checked={false}
      disabled={!canWrite}
      aria-label={gt`Mark ${{ title: todo.title }} done`}
      onCheckedChange={() =>
        void complete({
          environmentId: todo.environmentId,
          input: { id: todo.id, status: "done" },
        })
      }
    />
  );
}

/** Unfinished to-dos due today or earlier, from every connected environment. */
function InboxDueTodos(props: {
  readonly todos: ReadonlyArray<EnvironmentTodo>;
  readonly today: string;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const projectName = useProjectName();
  const [editing, setEditing] = useState<OpenedTodo | null>(null);
  const openTodo = useOpenTodo();
  if (props.todos.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-xs font-medium text-muted-foreground">
        {gt`Your to-dos due`} · {props.todos.length}
      </h2>
      <ul className="flex flex-col">
        {props.todos.map((todo) => (
          <li
            key={`${todo.environmentId}:${todo.id}`}
            className="flex items-center gap-1 rounded-md hover:bg-accent"
          >
            <span className="flex size-8 shrink-0 items-center justify-center">
              <CompleteTodoCheckbox todo={todo} />
            </span>
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-3 py-1.5 pe-2 text-left"
              onClick={() => void openTodo(todo).then(setEditing)}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{todo.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {todo.projectId === null
                    ? null
                    : projectName({ environmentId: todo.environmentId, projectId: todo.projectId })}
                </span>
              </span>
              <span
                className={
                  todo.dueDate === props.today
                    ? "shrink-0 text-xs text-warning-foreground"
                    : "shrink-0 text-xs text-destructive-foreground tabular-nums"
                }
              >
                {todo.dueDate === props.today
                  ? gt`Due today`
                  : gt`Overdue · ${{ day: formatTodoDay(todo.dueDate ?? props.today, locale, props.today) }}`}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {editing !== null ? (
        <TodoDialog target={{ kind: "edit", todo: editing }} onClose={() => setEditing(null)} />
      ) : null}
    </section>
  );
}

function threadActivityAt(thread: EnvironmentThreadShell): string {
  return thread.latestRun?.completedAt ?? thread.latestRun?.requestedAt ?? thread.updatedAt;
}

function InboxSection(props: {
  readonly title: string;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const projectName = useProjectName();
  const { environments } = useEnvironments();
  const showEnvironment = environments.length > 1;
  if (props.threads.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-xs font-medium text-muted-foreground">
        {props.title} · {props.threads.length}
      </h2>
      <ul className="flex flex-col">
        {props.threads.map((thread) => (
          <li key={`${thread.environmentId}:${thread.id}`}>
            <button
              type="button"
              className="flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left hover:bg-accent"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: scopeThreadRef(thread.environmentId, thread.id),
                })
              }
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{thread.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {isGlobalOrchestratorThreadId(thread.id)
                    ? gt`Global orchestrator`
                    : projectName(thread)}
                  {showEnvironment
                    ? ` · ${
                        environments.find(
                          (environment) => environment.environmentId === thread.environmentId,
                        )?.label ?? thread.environmentId
                      }`
                    : ""}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                <RelativeTime timestamp={threadActivityAt(thread)} />
              </span>
            </button>
            <InboxAnswers thread={thread} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function InboxRecaps() {
  const { environments, isReady } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  if (!isReady)
    return (
      <p role="status">
        <T>Loading…</T>
      </p>
    );
  if (connected.length === 0) {
    return (
      <div className="flex justify-center py-12">
        <Button render={<Link to="/settings/connections" />} size="sm">
          <T>Connect an environment</T>
        </Button>
      </div>
    );
  }
  const supported = connected.filter(
    (environment) => environment.serverConfig?.environment.capabilities.threadNotes === true,
  );
  if (supported.length === 0 && connected.some((environment) => !environment.serverConfig)) {
    return (
      <p role="status">
        <T>Loading…</T>
      </p>
    );
  }
  if (supported.length === 0) {
    return (
      <p className="py-12 text-center text-sm text-muted-foreground">
        <T>Update this environment's CCode server to save daily recaps.</T>
      </p>
    );
  }
  return (
    <>
      {supported.map((environment) => (
        <EnvironmentRecaps
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={supported.length > 1 ? environment.label : null}
        />
      ))}
    </>
  );
}

function EnvironmentRecaps(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const recaps = useEnvironmentQuery(
    threadNotesEnvironment.recaps({ environmentId: props.environmentId, input: {} }),
  );
  const saveRecap = useAtomCommand(threadNotesEnvironment.saveRecap, "daily recap save");
  const deleteRecap = useAtomCommand(threadNotesEnvironment.deleteRecap, "daily recap delete");
  const threads = useQuietThreadShells().filter(
    (thread) => thread.environmentId === props.environmentId,
  );
  const projectName = useProjectName();
  const [expanded, setExpanded] = useState<string | null>(null);
  const today = localDayOf(useNowIso());
  const list = recaps.data?.recaps ?? [];

  const saveToday = async () => {
    const draft = buildDailyRecap({ day: today, threads, projectName, resolve: messages });
    const result = await saveRecap({
      environmentId: props.environmentId,
      input: { day: today, ...draft },
    });
    if (result._tag === "Success") {
      setExpanded(today);
      toastManager.add({ type: "success", title: gt`Saved today's recap` });
    }
  };

  const render = (recap: DailyRecap) =>
    renderWikiLinks(recap.markdown, (title) => {
      const target = resolveWikiLink(title, threads);
      return target === null
        ? null
        : formatThreadLink({ environmentId: props.environmentId, threadId: target.id }, title);
    });

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
          {props.label ?? gt`Daily recaps`}
        </h2>
        <Button
          size="xs"
          variant="outline"
          disabled={recaps.data === null}
          onClick={() => void saveToday()}
        >
          {list.some((recap) => recap.day === today)
            ? gt`Update today's recap`
            : gt`Save today's recap`}
        </Button>
      </div>
      {recaps.error !== null && recaps.data === null ? (
        <div className="flex items-center gap-2">
          <p
            role="alert"
            className="min-w-0 flex-1 wrap-anywhere text-sm text-destructive-foreground"
          >
            {recaps.error}
          </p>
          <Button size="xs" variant="outline" disabled={recaps.isPending} onClick={recaps.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : recaps.data === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : list.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>Save a recap at the end of the day to keep what happened across your threads.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {list.map((recap) => {
            const open = expanded === recap.day;
            return (
              <li key={recap.day} className="rounded-lg border">
                <div className="flex items-center gap-1 pe-1">
                  <button
                    type="button"
                    aria-expanded={open}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm"
                    onClick={() => setExpanded(open ? null : recap.day)}
                  >
                    {open ? (
                      <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    ) : (
                      <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{recap.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {gt`${plural({ count: recap.threadCount }, { one: part`${{ count: recap.threadCount }} thread`, other: part`${{ count: recap.threadCount }} threads` })}`}
                    </span>
                  </button>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Delete recap for ${{ day: recap.day }}`}
                    onClick={() =>
                      void deleteRecap({
                        environmentId: props.environmentId,
                        input: { day: recap.day },
                      })
                    }
                  >
                    <Trash2Icon aria-hidden="true" />
                  </Button>
                </div>
                {open ? (
                  <div className="border-t px-3 py-2 text-sm">
                    <ChatMarkdown
                      text={render(recap)}
                      cwd={undefined}
                      environmentId={props.environmentId}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
