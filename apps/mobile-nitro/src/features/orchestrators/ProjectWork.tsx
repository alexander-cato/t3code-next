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
import { Text, useRootContext, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar, useSearchField } from "../../ui/NavigationBar.tsx";
import { useTextRoles } from "../../ui/typography.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

import {
  initialWorkBrowse,
  projectWorkInput,
  projectWorkView,
  startOfToday,
  type WorkBrowse,
  type WorkFilter,
  workFilterLabel,
  type WorkNode,
  workStanding,
  type WorkView,
  workViewNodes,
  workFinishedCount,
  workNodeLabel,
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
  nodeTone,
  toneColor,
  WorkCard,
  WorkDetail,
  WorkRow,
  type WorkRowContext,
} from "./ProjectWorkRows.tsx";
import { useWorkBack } from "./useWorkBack.ts";

/** The list's width beside the selected task's pane. */
const LIST_WIDTH = 412;
/** The width at which the selected task gets a pane beside the list, as on an iPad. */
const TWO_PANES = 760;

export const useTwoPanes = () => useViewControllerSize(useRootContext()).width >= TWO_PANES;

/** Where a list stands: its search and filter, its pages, and the groups the user folded. */
interface WorkPlace {
  readonly browse: WorkBrowse;
  readonly closedPages: readonly ProjectTaskCursor[];
  readonly waitingOpen?: boolean;
  readonly finishedOpen?: boolean;
}

const placeAt = (filter: WorkFilter, query = ""): WorkPlace => ({
  browse: { ...initialWorkBrowse, filter, query },
  closedPages: [],
});

const NO_PAGE = Atom.make(AsyncResult.initial<never>());

export function ProjectTasksScreen() {
  const ref = useRoute().params as DetailRoutes["ProjectTasks"];
  return <ProjectWork projectRef={ref} />;
}

interface ProjectWorkProps {
  /** The Work options, behind the bar's ellipsis. */
  readonly menu?: ReadonlyArray<MenuItem>;
  readonly projectRef: ScopedProjectRef;
  /** In a column beside a chat there is no room for a pane, however wide the screen is. */
  readonly column?: boolean;
  readonly children?: ReactNode;
}

export function ProjectWork(props: ProjectWorkProps) {
  const { environmentId, projectId } = props.projectRef;
  return <ProjectList key={JSON.stringify([environmentId, projectId])} {...props} />;
}

function ProjectList({ projectRef: ref, column = false, children, menu }: ProjectWorkProps) {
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
  const [place, setPlace] = useState(() => placeAt("all"));
  const field = useSearchField();
  const title = project?.title ?? m(msg("Work"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: title, subtitle: m(msg("Work")) }}
        search={{
          placeholder: m(msg("Search tasks")),
          debounceMs: 180,
          field,
          onChange: (text) => {
            const query = text.trim().slice(0, 256);
            setPlace((current) =>
              current.browse.query === query ? current : placeAt(current.browse.filter, query),
            );
          },
        }}
        {...(menu ? { menu: { title: m(msg("Work options")), items: menu } } : {})}
      />
      {canRead && supported ? (
        <TaskPages
          projectRef={ref}
          column={column}
          connected={connected}
          title={title}
          place={place}
          setPlace={setPlace}
          onFilter={(filter) => {
            setPlace(placeAt(filter));
            field.setText("");
          }}
        >
          {children}
        </TaskPages>
      ) : (
        <ScrollPage paddingTop={12}>
          <Note
            text={
              connected
                ? m(msg("Not available on this environment"))
                : m(msg("Environment offline"))
            }
          />
        </ScrollPage>
      )}
    </View>
  );
}

function useWorkPage({
  group,
  enabled,
  projectRef: { environmentId, projectId },
  place,
  setPlace,
  today,
  creations,
}: {
  readonly group: ProjectTaskGroup;
  readonly enabled: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly place: WorkPlace;
  readonly setPlace: (place: WorkPlace) => void;
  readonly today: string;
  readonly creations?: readonly ProjectWorkCreation[];
}) {
  const m = useMessages();
  const pages = group === "open" ? place.browse.pages : place.closedPages;
  const [receipts, setReceipts] = useState<ProjectWorkReceipts>(() => new Map());
  const { matches, input } = projectWorkInput(projectId, group, { ...place.browse, pages }, today);
  const request =
    enabled && matches ? orchestrators.projectTasks({ environmentId, input }) : NO_PAGE;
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
    rows: matches ? page.items : [],
    next: matches ? page.nextCursor : null,
    shipped: data?.shipped,
    pages: matches ? pages : [],
    setPages: (next: readonly ProjectTaskCursor[]) =>
      setPlace(
        group === "open"
          ? { ...place, browse: { ...place.browse, pages: next } }
          : { ...place, closedPages: next },
      ),
    waiting: result.waiting,
    loading: enabled && matches && !data && result._tag !== "Failure",
    error:
      result._tag === "Failure"
        ? (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")))
        : null,
    retry,
  };
}

type WorkPage = Pick<ReturnType<typeof useWorkPage>, "pages" | "next" | "setPages" | "waiting">;

function TaskPages({
  children,
  connected,
  projectRef,
  column,
  title,
  place,
  setPlace,
  onFilter,
}: {
  readonly children?: ReactNode;
  readonly connected: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly column: boolean;
  readonly place: WorkPlace;
  readonly setPlace: (place: WorkPlace) => void;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly title: string;
}) {
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const wide = useTwoPanes() && !column;
  const bottomPadding = useListBottomPadding(24);
  const { filter, query } = place.browse;
  useWorkBack(filter !== "all", () => onFilter("all"));
  const [selected, setSelected] = useState<ThreadId | null>(null);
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
  const shared = {
    enabled: connected && focused && foreground,
    projectRef,
    place,
    setPlace,
    today: startOfToday(useNowMinuteMs()),
  };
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
  const filtered = query !== "" || filter !== "all";
  const view = projectWorkView(
    current.rows.filter((row) => !row.creation),
    closed.rows,
    prompts,
    query,
    filter,
    m,
  );
  const waitingOpen = place.waitingOpen ?? (filtered || view.waitingOpen);
  const finishedOpen = place.finishedOpen ?? filtered;
  const nodes = workViewNodes(view, waitingOpen, finishedOpen);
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
  const family = filtered ? null : children;
  const loading = current.loading || closed.loading;
  const failed = !!current.error || !!closed.error;
  const moreOpen = current.next !== null || current.pages.length > 0;
  const moreFinished = closed.next !== null || closed.pages.length > 0;
  const empty = creations.length === 0 && view.empty && !moreOpen && !moreFinished;
  const complete = connected && !filtered && !loading && !failed && !moreOpen;

  const list = (
    <ScrollPage lazy paddingTop={12} paddingHorizontal={16} paddingBottom={bottomPadding} gap={12}>
      {!connected && <Note text={m(msg("Environment offline"))} />}
      <Standing
        key="standing"
        standing={workStanding(view.answerCount, current.shipped ?? closed.shipped, m, complete)}
        filter={filter}
        onFilter={onFilter}
      />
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
      {current.error ? <LoadError key="error" error={current.error} retry={current.retry} /> : null}
      {view.waitingCount ? (
        <FoldGroup
          key="waiting"
          label={m(msg("Waiting"))}
          count={String(view.waitingCount)}
          digest={view.waitingDigest}
          open={waitingOpen}
          onOpenChange={(open) => setPlace({ ...place, waitingOpen: open })}
        >
          {view.waiting.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} />
          ))}
        </FoldGroup>
      ) : null}
      {moreOpen ? <Pager key="pager" page={current} /> : null}
      {view.done.length || view.otherOutcomes.length || closed.error || moreFinished ? (
        <FoldGroup
          key="finished"
          label={m(msg("Finished"))}
          finished
          count={workFinishedCount(view, closed.next !== null, closed.pages.length > 0)}
          open={finishedOpen}
          onOpenChange={(open) => setPlace({ ...place, finishedOpen: open })}
        >
          {view.done.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} tone="finished" />
          ))}
          {view.otherOutcomes.length ? (
            <GroupTitle
              inner
              label={m(msg("Other outcomes"))}
              count={String(view.otherOutcomes.length)}
              tone="waiting"
            />
          ) : null}
          {view.otherOutcomes.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} />
          ))}
          {closed.error ? <LoadError error={closed.error} retry={closed.retry} /> : null}
          <Pager page={closed} />
          {filter === "finished" ? null : (
            <GroupedRow
              title={m(msg("Search all finished work"))}
              icon="magnifyingglass"
              onPress={() => onFilter("finished")}
            />
          )}
        </FoldGroup>
      ) : null}
      {loading && empty ? (
        <GroupedRow key="loading" title={m(msg("Loading…"))} />
      ) : connected && empty && !failed ? (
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

/** "2 need you · 3 shipped today". The shipped count lists that work, with a way back. */
export function Standing({
  standing,
  filter,
  onFilter,
}: {
  readonly standing: ReturnType<typeof workStanding>;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  if (filter !== "all")
    return (
      <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
        <Button
          compact
          tone="text"
          icon="chevron.left"
          label={m(msg("Back to Work"))}
          onPress={() => onFilter("all")}
        />
        <Text fontSize={size("footnote")} fontWeight="medium" color={theme.foreground}>
          {workFilterLabel(filter, m)}
        </Text>
      </View>
    );
  if (!standing.need && !standing.shipped) return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
      }}
    >
      {standing.need ? (
        <Text fontSize={size("footnote")} color={theme.muted}>
          {standing.need}
        </Text>
      ) : null}
      {standing.need && standing.shipped ? (
        <Text fontSize={size("footnote")} color={theme.muted}>
          ·
        </Text>
      ) : null}
      {standing.shipped ? (
        <View layout={{ minHeight: 44, justifyContent: "center" }}>
          <Text fontSize={size("footnote")} color={theme.primaryText}>
            {standing.shipped}
          </Text>
          <MenuOverlay
            accessibilityTitle={standing.shipped}
            items={[]}
            onSelect={() => {}}
            onPress={() => onFilter("shipped")}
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
  const bottomPadding = useListBottomPadding(24);
  if (!node) return null;
  const { row } = node;
  const answer = view.answers.find(({ tasks }) =>
    tasks.some((task) => task.threadId === row.threadId),
  );
  return (
    <ScrollPage
      lazy
      key={row.threadId}
      paddingTop={24}
      paddingHorizontal={24}
      paddingBottom={bottomPadding}
      gap={12}
    >
      <View key="title" layout={{ gap: 4 }}>
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={toneColor(theme, answer ? "need" : nodeTone(node))}
        >
          {answer ? m(msg("Needs you")) : workNodeLabel(node, m)}
        </Text>
        <Text fontSize={size("title")} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {row.title}
        </Text>
      </View>
      {answer?.prompts.map((prompt) => (
        <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} pane />
      ))}
      <WorkDetail key="detail" context={context} node={node} pane />
    </ScrollPage>
  );
}

export function LoadError({
  error,
  retry,
}: {
  readonly error: string;
  readonly retry: () => void;
}) {
  const m = useMessages();
  return <GroupedRow title={m(msg("Retry"))} subtitle={error} onPress={retry} />;
}

export function Pager({ page }: { readonly page: WorkPage }) {
  const m = useMessages();
  const { next, pages } = page;
  if (!next && !pages.length) return null;
  return (
    <View>
      {pages.length ? (
        <GroupedRow
          title={m(msg("Previous page"))}
          icon="chevron.left"
          onPress={() => page.setPages(pages.slice(0, -1))}
        />
      ) : null}
      {next ? (
        <GroupedRow
          title={m(msg("Next page"))}
          chevron
          disabled={page.waiting}
          onPress={() => page.setPages([...pages, next])}
        />
      ) : null}
    </View>
  );
}
