import { pendingTasksAtom, launchingChatsAtom, sendingWorkAtom } from "../../state/threadOutbox.ts";
import { PendingTaskRow } from "../home/PendingTaskRow.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { filterGroup, filterMenu } from "../../ui/NavigationBar.tsx";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  projectWorkStateLabel,
  type ProjectWorkReceipts,
  projectWorkPage,
  PROJECT_TASK_STATES,
  projectTaskStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  selectEnvironmentQueryTimestamp,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  type ProjectTaskCursor,
  type ProjectTaskGroup,
  type ProjectTaskState,
  projectTaskGroup,
} from "@t3tools/contracts/orchestrators";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

import { projectWorkSections } from "@t3tools/client-runtime/project-work";
import type { ProjectWorkCreation } from "@t3tools/client-runtime/orchestrator-presentation";
import { projectPromptsAtom } from "../../state/orchestrators.ts";
import { Note } from "./WorkDetails.tsx";
import {
  AnswerBlock,
  FoldGroup,
  GroupTitle,
  WorkCard,
  WorkRow,
  type WorkRowContext,
} from "./ProjectWorkRows.tsx";

const NO_PAGE = Atom.make(AsyncResult.initial<never>());

export function ProjectTasksScreen() {
  const ref = useRoute().params as DetailRoutes["ProjectTasks"];
  return <ProjectWork projectRef={ref} />;
}

export function ProjectWork({
  projectRef: ref,
  children,
  header,
}: {
  readonly header?: ReactNode;
  readonly projectRef: ScopedProjectRef;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, projectId } = ref;
  const project = useAtomValue(environmentProjects.projectAtom({ environmentId, projectId }));
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const supported = useAtomValue(orchestrators.arrangementAtom, (all) =>
    all.globalByEnvironmentId.has(environmentId),
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const [state, setState] = useState<ProjectTaskState | "all">("all");
  const [search, setSearch] = useState("");
  const query = search.trim().slice(0, 256);
  const title = project?.title ?? m(msg("Work"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: title,
          subtitle: state === "all" ? m(msg("Work")) : projectTaskStateLabel(state, m),
        }}
        search={{ placeholder: m(msg("Search tasks")), debounceMs: 180, onChange: setSearch }}
        filters={filterMenu([
          filterGroup<ProjectTaskState | "all">(
            m(msg("Status")),
            [
              { value: "all", label: m(msg("All states")) },
              ...PROJECT_TASK_STATES.map((value) => ({
                value,
                label: projectTaskStateLabel(value, m),
              })),
            ],
            state,
            setState,
          ),
        ])}
      />
      {header}
      {canRead && supported ? (
        <TaskPages
          key={JSON.stringify([environmentId, projectId])}
          projectRef={ref}
          connected={connected}
          title={title}
          state={state}
          query={query}
        >
          {children}
        </TaskPages>
      ) : (
        <GroupedRow
          title={
            connected ? m(msg("Not available on this environment")) : m(msg("Environment offline"))
          }
        />
      )}
    </View>
  );
}

function useWorkPage({
  group,
  enabled,
  projectRef: { environmentId, projectId },
  query,
  state,
  creations,
}: {
  readonly group: ProjectTaskGroup;
  readonly enabled: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
  readonly state: ProjectTaskState | "all";
  readonly creations?: readonly ProjectWorkCreation[];
}) {
  const m = useMessages();
  const asked = state === "all" || projectTaskGroup(state) === group;
  const search = JSON.stringify([state, query]);
  const [position, setPosition] = useState<{
    readonly search: string;
    readonly cursors: readonly ProjectTaskCursor[];
  }>({ search, cursors: [] });
  const cursors = position.search === search ? position.cursors : [];
  const cursor = cursors.at(-1);
  const [receipts, setReceipts] = useState<ProjectWorkReceipts>(() => new Map());
  const input = {
    projectId,
    query,
    ...(state === "all" ? { group } : { state }),
    ...(cursor ? { cursor } : {}),
  };
  const request = enabled && asked ? orchestrators.projectTasks({ environmentId, input }) : NO_PAGE;
  const result = useAtomValue(request);
  const retry = useAtomRefresh(request);
  const data = AsyncResult.getOrElse(result, () => null);
  const page = projectWorkPage(
    environmentId,
    input,
    data,
    useAtomValue(orchestrators.projectStandingsAtom),
    useAtomValue(orchestrators.arrangementAtom),
    useEnvironmentScope(environmentId, AuthSourceControlWriteScope),
    creations,
    creations ? receipts : undefined,
    selectEnvironmentQueryTimestamp(result),
  );
  if (creations && page.acknowledged !== receipts) setReceipts(page.acknowledged);
  return {
    rows: asked ? page.items : [],
    next: asked ? page.nextCursor : null,
    cursors,
    setCursors: (next: readonly ProjectTaskCursor[]) => setPosition({ search, cursors: next }),
    waiting: result.waiting,
    loading: enabled && asked && !data && result._tag !== "Failure",
    error:
      asked && result._tag === "Failure"
        ? (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")))
        : null,
    retry,
  };
}

type WorkPage = ReturnType<typeof useWorkPage>;

function TaskPages({
  children,
  connected,
  projectRef,
  state,
  title,
  query,
}: {
  readonly children?: ReactNode;
  readonly connected: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly state: ProjectTaskState | "all";
  readonly query: string;
  readonly title: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, projectId } = projectRef;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [waitingOpen, setWaitingOpen] = useState(false);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const prompts = useAtomValue(projectPromptsAtom(projectRef, canWrite));
  const lead = useAtomValue(orchestrators.arrangementAtom, (all) =>
    all.orchestrators.find(
      (owner) => owner.environmentId === environmentId && owner.projectId === projectId,
    ),
  );
  const pending = new Map(
    useAtomValue(pendingTasksAtom)
      .filter((task) => task.environmentId === environmentId && task.projectId === projectId)
      .map((task) => [task.threadId, task] as const),
  );
  const launching = useAtomValue(launchingChatsAtom);
  const sending = useAtomValue(sendingWorkAtom);
  const shared = { enabled: connected && focused && foreground, projectRef, query, state };
  const current = useWorkPage({
    ...shared,
    group: "open",
    creations: [
      ...Array.from(
        pending.values(),
        ({ environmentId, projectId, threadId, title, createdAt }) => ({
          environmentId,
          projectId,
          threadId,
          title,
          createdAt,
          phase: "unsent" as const,
        }),
      ),
      ...launching.map(({ environmentId, projectId, threadId, title, createdAt }) => ({
        environmentId,
        projectId,
        threadId,
        title,
        createdAt,
        phase: "sending" as const,
      })),
      ...sending,
    ],
  });
  const closed = useWorkPage({ ...shared, group: "finished" });
  const creations = current.rows.filter((row) => row.creation);
  const seen = new Set(current.rows.map((row) => row.threadId));
  const sections = projectWorkSections(
    [
      ...current.rows.filter((row) => !row.creation),
      ...closed.rows.filter((row) => !seen.has(row.threadId)),
    ],
    prompts,
    state,
    query,
    m,
  );
  const context: WorkRowContext = { environmentId, project: title, leadThreadId: lead?.threadId };
  const filtered = query !== "" || state !== "all";
  const family = filtered ? null : children;
  const empty =
    creations.length +
      sections.answers.length +
      sections.blocked.length +
      sections.working.length +
      sections.waitingCount +
      sections.finished.length ===
    0;
  const more = current.next !== null || current.cursors.length > 0;

  return (
    <ScrollPage lazy paddingTop={12} paddingHorizontal={16} paddingBottom={24} gap={12}>
      {!connected && <Note text={m(msg("Environment offline"))} />}
      {sections.answers.length ? (
        <WorkCard key="answers" background={theme.warningBackground}>
          <GroupTitle
            label={m(msg("Needs your answer"))}
            count={String(sections.answerCount)}
            tone="need"
          />
          {sections.answers.map((answer) => (
            <AnswerBlock key={answer.key} context={context} answer={answer} />
          ))}
        </WorkCard>
      ) : null}
      {sections.blocked.length ? (
        <WorkCard key="blocked">
          <GroupTitle
            label={m(msg("Blocked"))}
            count={String(sections.blocked.length)}
            tone="blocked"
          />
          {sections.blocked.map((row) => (
            <WorkRow key={row.threadId} context={context} row={row} tone="blocked" agentLine />
          ))}
        </WorkCard>
      ) : null}
      {sections.working.length ? (
        <WorkCard key="working">
          <GroupTitle
            label={m(msg("Working now"))}
            count={String(sections.working.length)}
            tone="working"
          />
          {sections.working.map((row) => (
            <WorkRow key={row.threadId} context={context} row={row} tone="working" agentLine />
          ))}
        </WorkCard>
      ) : null}
      {creations.map((row) => {
        const task = row.creation === "unsent" ? pending.get(row.threadId) : undefined;
        return task ? (
          <PendingTaskRow
            key={row.threadId}
            task={task}
            showDivider={false}
            machine={undefined}
            environmentLabel={null}
            projectIconFallbacks={undefined}
          />
        ) : (
          <GroupedRow
            key={row.threadId}
            title={row.title}
            subtitle={projectWorkStateLabel(row, m)}
            disabled
          />
        );
      })}
      {current.error ? <LoadError key="error" page={current} /> : null}
      {sections.waitingCount ? (
        <FoldGroup
          key="waiting"
          label={m(msg("Waiting"))}
          count={`${sections.waitingCount}${more ? "+" : ""}`}
          reveal={filtered}
          expanded={waitingOpen}
          onExpandedChange={setWaitingOpen}
        >
          {sections.waiting.map((group) => (
            <View key={group.key}>
              <GroupTitle
                label={group.label}
                count={String(group.rows.length)}
                tone="waiting"
                inner
              />
              {group.rows.map((row) => (
                <WorkRow key={row.threadId} context={context} row={row} tone="waiting" />
              ))}
            </View>
          ))}
          <Pager page={current} />
        </FoldGroup>
      ) : more ? (
        <Pager key="pager" page={current} />
      ) : null}
      {sections.finished.length || closed.error || closed.next || closed.cursors.length ? (
        <FoldGroup
          key="finished"
          label={m(msg("Finished"))}
          finished
          count={`${closed.cursors.length * 40 + sections.finished.length}${closed.next ? "+" : ""}`}
          reveal={filtered}
          expanded={finishedOpen}
          onExpandedChange={setFinishedOpen}
        >
          {sections.finished.map((row) => (
            <WorkRow key={row.threadId} context={context} row={row} tone="finished" />
          ))}
          {closed.error ? <LoadError page={closed} /> : null}
          <Pager page={closed} />
        </FoldGroup>
      ) : null}
      {(current.loading || closed.loading) && empty ? (
        <GroupedRow key="loading" title={m(msg("Loading…"))} />
      ) : empty && !current.error && !closed.error && !family ? (
        <GroupedRow
          key="empty"
          title={filtered ? m(msg("No results found.")) : m(msg("No tasks in this project."))}
        />
      ) : null}
      {family}
    </ScrollPage>
  );
}

function LoadError({ page }: { readonly page: WorkPage }) {
  const m = useMessages();
  return <GroupedRow title={m(msg("Retry"))} subtitle={page.error ?? ""} onPress={page.retry} />;
}

function Pager({ page }: { readonly page: WorkPage }) {
  const m = useMessages();
  const { next, cursors } = page;
  if (!next && !cursors.length) return null;
  return (
    <View>
      {cursors.length ? (
        <GroupedRow
          title={m(msg("Previous page"))}
          icon="chevron.left"
          onPress={() => page.setCursors(cursors.slice(0, -1))}
        />
      ) : null}
      {next ? (
        <GroupedRow
          title={m(msg("Next page"))}
          chevron
          disabled={page.waiting}
          onPress={() => page.setCursors([...cursors, next])}
        />
      ) : null}
    </View>
  );
}
