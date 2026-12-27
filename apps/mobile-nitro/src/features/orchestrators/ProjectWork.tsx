import { pendingTasksAtom, launchingChatsAtom, sendingWorkAtom } from "../../state/threadOutbox.ts";
import { PendingTaskRow } from "../home/PendingTaskRow.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  projectWorkStateLabel,
  type ProjectWorkReceipts,
  projectWorkPage,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  selectEnvironmentQueryTimestamp,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { type ProjectTaskCursor, type ProjectTaskGroup } from "@t3tools/contracts/orchestrators";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { useCanUseSplitInspector } from "../../navigation/splitView.ts";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTextRoles } from "../../ui/typography.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

import {
  startOfToday,
  type WorkNode,
  workStanding,
  type WorkView,
  workView,
  workViewNodes,
} from "@t3tools/client-runtime/project-work";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectWorkCreation } from "@t3tools/client-runtime/orchestrator-presentation";
import { projectPromptsAtom } from "../../state/orchestrators.ts";
import { Note } from "./WorkDetails.tsx";
import {
  AnswerBlock,
  FoldGroup,
  GroupTitle,
  Prompt,
  WorkCard,
  WorkDetail,
  WorkRow,
  type WorkRowContext,
} from "./ProjectWorkRows.tsx";

/** The list's width beside the selected task's pane. */
export const LIST_WIDTH = 412;

const NO_PAGE = Atom.make(AsyncResult.initial<never>());

export function ProjectTasksScreen() {
  const ref = useRoute().params as DetailRoutes["ProjectTasks"];
  return <ProjectWork projectRef={ref} />;
}

export function ProjectWork({
  projectRef: ref,
  children,
  menu,
}: {
  /** The Work options, behind the bar's ellipsis. */
  readonly menu?: ReadonlyArray<MenuItem>;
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
  const [search, setSearch] = useState("");
  const query = search.trim().slice(0, 256);
  const title = project?.title ?? m(msg("Work"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: title, subtitle: m(msg("Work")) }}
        search={{ placeholder: m(msg("Search tasks")), debounceMs: 180, onChange: setSearch }}
        {...(menu ? { menu: { title: m(msg("Work options")), items: menu } } : {})}
      />
      {canRead && supported ? (
        <TaskPages
          key={JSON.stringify([environmentId, projectId])}
          projectRef={ref}
          connected={connected}
          title={title}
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
  shippedSince,
  creations,
}: {
  readonly group: ProjectTaskGroup;
  readonly enabled: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
  /** Asks the first page how many tasks shipped since then. */
  readonly shippedSince?: string;
  readonly creations?: readonly ProjectWorkCreation[];
}) {
  const m = useMessages();
  const [position, setPosition] = useState<{
    readonly search: string;
    readonly cursors: readonly ProjectTaskCursor[];
  }>({ search: query, cursors: [] });
  const cursors = position.search === query ? position.cursors : [];
  const cursor = cursors.at(-1);
  const [receipts, setReceipts] = useState<ProjectWorkReceipts>(() => new Map());
  const input = {
    projectId,
    query,
    group,
    ...(cursor ? { cursor } : shippedSince ? { shippedSince } : {}),
  };
  const request = enabled ? orchestrators.projectTasks({ environmentId, input }) : NO_PAGE;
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
    rows: page.items,
    next: page.nextCursor,
    shipped: data?.shipped,
    cursors,
    setCursors: (next: readonly ProjectTaskCursor[]) =>
      setPosition({ search: query, cursors: next }),
    waiting: result.waiting,
    loading: enabled && !data && result._tag !== "Failure",
    error:
      result._tag === "Failure"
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
  title,
  query,
}: {
  readonly children?: ReactNode;
  readonly connected: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
  readonly title: string;
}) {
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const wide = useCanUseSplitInspector();
  const [selected, setSelected] = useState<ThreadId | null>(null);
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
  const shared = { enabled: connected && focused && foreground, projectRef, query };
  const current = useWorkPage({
    ...shared,
    group: "open",
    shippedSince: startOfToday(useNowMinuteMs()),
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
  const view = workView(
    [
      ...current.rows.filter((row) => !row.creation),
      ...closed.rows.filter((row) => !seen.has(row.threadId)),
    ],
    prompts,
    query,
    m,
  );
  const nodes = workViewNodes(view);
  const shown = wide
    ? (nodes.find((node) => node.row.threadId === selected) ?? nodes[0] ?? null)
    : null;
  const context: WorkRowContext = {
    environmentId,
    project: title,
    leadThreadId: lead?.threadId,
    selectedThreadId: shown?.row.threadId ?? null,
    select: wide ? setSelected : undefined,
  };
  const filtered = query !== "";
  const family = filtered ? null : children;
  const finished = [...view.done, ...view.otherOutcomes];
  const empty = creations.length === 0 && view.empty;
  const more = current.next !== null || current.cursors.length > 0;

  const list = (
    <ScrollPage lazy paddingTop={12} paddingHorizontal={16} paddingBottom={24} gap={12}>
      {!connected && <Note text={m(msg("Environment offline"))} />}
      {empty ? null : (
        <Standing
          key="standing"
          standing={workStanding(view.answerCount, current.shipped, m)}
          onShipped={() => setFinishedOpen(true)}
        />
      )}
      <NeedsYou key="answers" view={view} context={context} />
      {view.blocked.length ? (
        <WorkCard key="blocked">
          <GroupTitle
            label={m(msg("Blocked"))}
            count={String(view.blocked.length)}
            tone="blocked"
          />
          {view.blocked.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} tone="blocked" />
          ))}
        </WorkCard>
      ) : null}
      {view.working.length ? (
        <WorkCard key="working">
          <GroupTitle
            label={m(msg("Working now"))}
            count={String(view.working.length)}
            tone="working"
          />
          {view.working.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} tone="working" />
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
      {view.waitingCount ? (
        <FoldGroup
          key="waiting"
          label={m(msg("Waiting"))}
          count={`${view.waitingCount}${more ? "+" : ""}`}
          reveal={filtered || view.waitingOpen}
          expanded={waitingOpen}
          onExpandedChange={setWaitingOpen}
        >
          {view.waiting.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} />
          ))}
          <Pager page={current} />
        </FoldGroup>
      ) : more ? (
        <Pager key="pager" page={current} />
      ) : null}
      {finished.length || closed.error || closed.next || closed.cursors.length ? (
        <FoldGroup
          key="finished"
          label={m(msg("Finished"))}
          finished
          count={`${closed.cursors.length * 40 + finished.length}${closed.next ? "+" : ""}`}
          reveal={filtered}
          expanded={finishedOpen}
          onExpandedChange={setFinishedOpen}
        >
          {finished.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} tone="finished" />
          ))}
          {closed.error ? <LoadError page={closed} /> : null}
          <Pager page={closed} />
        </FoldGroup>
      ) : null}
      {(current.loading || closed.loading) && empty ? (
        <GroupedRow key="loading" title={m(msg("Loading…"))} />
      ) : empty && !current.error && !closed.error && !family ? (
        filtered ? (
          <GroupedRow key="empty" title={m(msg("No results found."))} />
        ) : (
          <WorkEmpty key="empty" />
        )
      ) : null}
      {family}
    </ScrollPage>
  );
  return (
    <TwoPanes wide={wide} list={list}>
      <WorkPane view={view} node={shown} context={context} />
    </TwoPanes>
  );
}

/** The list alone, or at panel width with the selected task beside it on a wide screen. */
export function TwoPanes({
  wide,
  list,
  children,
}: {
  readonly wide: boolean;
  readonly list: ReactNode;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  if (!wide) return <>{list}</>;
  return (
    <View layout={{ flex: 1, flexDirection: "row" }}>
      <View layout={{ width: LIST_WIDTH }}>{list}</View>
      <View layout={{ width: 1 }} style={{ background: theme.separator }} />
      <View layout={{ flex: 1 }}>{children}</View>
    </View>
  );
}

/** "2 need you · 3 shipped today". The shipped count opens the finished tasks. */
export function Standing({
  standing,
  onShipped,
}: {
  readonly standing: ReturnType<typeof workStanding>;
  readonly onShipped: () => void;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 8 }}>
      <Text fontSize={size("footnote")} color={theme.muted}>
        {standing.need}
      </Text>
      {standing.shipped ? (
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <Text fontSize={size("footnote")} color={theme.muted}>
            ·
          </Text>
          <Text fontSize={size("footnote")} color={theme.primaryText}>
            {standing.shipped}
          </Text>
          <MenuOverlay
            accessibilityTitle={standing.shipped}
            items={[]}
            onSelect={() => {}}
            onPress={onShipped}
          />
        </View>
      ) : null}
    </View>
  );
}

export function WorkEmpty() {
  const m = useMessages();
  return (
    <GroupedRow
      title={m(msg("No tasks yet"))}
      subtitle={m(
        msg(
          "Ask the orchestrator for something. Each thing it takes on shows here, with the agents working on it.",
        ),
      )}
      disabled
    />
  );
}

export function NeedsYou({
  view,
  context,
  contextFor,
}: {
  readonly view: Pick<WorkView, "answers" | "answerCount">;
  readonly context: WorkRowContext;
  /** Where the blocks come from several projects, each one's own context. */
  readonly contextFor?: (answer: WorkView["answers"][number]) => WorkRowContext;
}) {
  const m = useMessages();
  const theme = useTheme();
  if (!view.answers.length) return null;
  return (
    <WorkCard background={theme.warningBackground}>
      <GroupTitle label={m(msg("Needs you"))} count={String(view.answerCount)} tone="need" />
      {view.answers.map((answer) => (
        <AnswerBlock key={answer.key} context={contextFor?.(answer) ?? context} answer={answer} />
      ))}
    </WorkCard>
  );
}

/** The selected task beside a wide list: what it asks, then everything its row leaves out. */
export function WorkPane({
  view,
  node,
  context,
}: {
  readonly view: Pick<WorkView, "answers">;
  readonly node: WorkNode | null;
  readonly context: WorkRowContext;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  if (!node) return null;
  const { row } = node;
  const answer = view.answers.find(({ tasks }) =>
    tasks.some((task) => task.threadId === row.threadId),
  );
  return (
    <ScrollPage
      key={row.threadId}
      paddingTop={24}
      paddingHorizontal={24}
      paddingBottom={24}
      gap={12}
    >
      <View layout={{ gap: 4 }}>
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={
            answer
              ? theme.warningForeground
              : row.state === "blocked"
                ? theme.danger
                : row.state === "working"
                  ? theme.working
                  : theme.muted
          }
        >
          {answer ? m(msg("Needs you")) : projectWorkStateLabel(row, m)}
        </Text>
        <Text fontSize={size("title")} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {row.title}
        </Text>
      </View>
      {answer?.prompts.map((prompt) => (
        <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} pane />
      ))}
      <WorkDetail context={context} node={node} pane />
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
