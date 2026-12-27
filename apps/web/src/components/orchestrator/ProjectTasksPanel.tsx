import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  projectWorkPage,
  projectWorkStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  startOfToday,
  workStanding,
  type WorkNode,
  workView,
  type WorkView,
  workViewNodes,
} from "@t3tools/client-runtime/project-work";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ProjectTaskCursor,
  type ProjectTaskGroup,
  projectTaskGroup,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  InboxIcon,
  PauseIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { useProject } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import {
  orchestratorEnvironment,
  projectPromptsAtom,
  useCanReadProjectTasks,
  useOrchestratorArrangement,
  useProjectStandings,
} from "../../state/orchestrators";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { useManagedChatActions } from "./OrchestratorChats";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { AnswerBlock, Prompt, WorkDetail, WorkRow, type WorkRowContext } from "./ProjectWorkRows";
import { useUnarchiveTask } from "./TaskDetails";

interface PanelProps {
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly children?: ReactNode;
  /** The header's ⋯ menu, where the list belongs to an orchestrator. */
  readonly menu?: ReactNode;
  readonly projectRef: ScopedProjectRef;
  readonly onNavigate?: (() => void) | undefined;
}

export default function ProjectTasksPanel(props: PanelProps) {
  const gt = useGT();
  const { environmentId } = props.projectRef;
  const available = useCanReadProjectTasks(environmentId);
  const destination = useOrchestratorPanelStore(
    (state) => props.threadRef && state.workByThreadKey[threadKey(props.threadRef)],
  );
  if (!available)
    return (
      <p
        role="status"
        className="p-4 text-sm text-muted-foreground"
      >{gt`Project tasks are unavailable.`}</p>
    );
  return (
    <ProjectTasks
      key={`${scopedProjectKey(props.projectRef)}:${destination?.revision ?? 0}`}
      {...props}
      reveal={destination?.filter ?? "all"}
    />
  );
}

/** Wide enough for the selected task to sit beside the list. */
const TWO_PANE_WIDTH = 760;

/** Whether the element has room for two panes. A panel is resized far more often than a window. */
export function useTwoPanes() {
  const [wide, setWide] = useState(false);
  const measure = (element: HTMLElement | null) => {
    if (!element) return;
    return observeResize(element, ([entry]) => {
      if (entry) setWide(entry.contentRect.width >= TWO_PANE_WIDTH);
    });
  };
  return [wide, measure] as const;
}

/** Arrow keys walk the rows in the order they are drawn, through every group and chain. */
export function moveWorkFocus(
  event: KeyboardEvent<HTMLElement>,
  select?: (threadId: ThreadId) => void,
) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  if (!(event.target instanceof HTMLElement) || !event.target.matches("[data-work-row]")) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-work-row]")];
  const at = rows.indexOf(event.target);
  const next =
    event.key === "Home"
      ? rows[0]
      : event.key === "End"
        ? rows.at(-1)
        : rows[at + (event.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  next.focus();
  const threadId = next.dataset.workRow;
  if (threadId) select?.(threadId as ThreadId);
}

/** The title, the standing line, search and the menu. No tabs: the list is the whole view. */
export function WorkHeader({
  title,
  need,
  shipped,
  onShipped,
  search,
  menu,
}: {
  readonly title: string;
  readonly need: number;
  readonly shipped: number | undefined;
  readonly onShipped?: (() => void) | undefined;
  readonly search?:
    | { readonly value: string; readonly set: (value: string) => void; readonly label: string }
    | undefined;
  readonly menu?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const searchId = useId();
  const [searching, setSearching] = useState(false);
  const standing = workStanding(need, shipped, m);
  const closeSearch = () => {
    search?.set("");
    setSearching(false);
    toggleRef.current?.focus();
  };
  const shown = search && (searching || search.value !== "");
  return (
    <div className="grid grid-cols-1 gap-1.5 border-b border-border/60 px-3 pt-2.5 pb-2">
      <div className="flex items-start gap-1">
        <div className="min-w-0 flex-1">
          <h3 dir="auto" className="wrap-anywhere font-medium text-sm">
            {title}
          </h3>
          <p className="text-muted-foreground text-xs">
            <span className={cn(need > 0 && "font-medium text-warning-foreground")}>
              {standing.need}
            </span>
            {standing.shipped ? (
              <>
                {" · "}
                {onShipped ? (
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm underline decoration-muted-foreground/40 underline-offset-3 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={onShipped}
                  >
                    {standing.shipped}
                  </button>
                ) : (
                  standing.shipped
                )}
              </>
            ) : null}
          </p>
        </div>
        {search ? (
          <Button
            ref={toggleRef}
            size="icon-xs"
            variant={shown ? "secondary" : "ghost-muted"}
            aria-label={search.label}
            aria-expanded={!!shown}
            aria-controls={searchId}
            onClick={() => (searching ? closeSearch() : setSearching(true))}
          >
            <SearchIcon aria-hidden />
          </Button>
        ) : null}
        {menu}
      </div>
      {search && shown ? (
        <InputGroup id={searchId}>
          <InputGroupInput
            ref={searchRef}
            autoFocus
            type="search"
            size="sm"
            aria-label={search.label}
            placeholder={search.label}
            maxLength={256}
            value={search.value}
            onChange={(event) => search.set(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              closeSearch();
            }}
          />
          {search.value ? (
            <InputGroupAddon align="inline-end">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Clear search`}
                onClick={() => {
                  search.set("");
                  searchRef.current?.focus();
                }}
              >
                <XIcon aria-hidden />
              </Button>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      ) : null}
    </div>
  );
}

function ProjectTasks({
  projectRef,
  reveal,
  menu,
  ...rest
}: PanelProps & { readonly reveal: ProjectTaskState | "all" }) {
  const gt = useGT();
  const m = useMessages();
  const project = useProject(projectRef);
  const environments = useEnvironmentIdentities();
  const environment =
    environments.length > 1
      ? environments.find(({ environmentId }) => environmentId === projectRef.environmentId)?.label
      : undefined;
  const title = [project?.title, environment].filter(Boolean).join(" · ") || gt`Project tasks`;
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim(), 180);
  const [wide, measure] = useTwoPanes();
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const [finishedOpen, setFinishedOpen] = useState(
    reveal !== "all" && projectTaskGroup(reveal) === "finished",
  );
  const finishedRef = useRef<HTMLElement>(null);
  const { environmentId, projectId } = projectRef;
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const today = startOfToday(Date.parse(`${useNowMinute()}:00.000Z`));
  const open = useWorkPage(projectRef, query, "open", today);
  const closed = useWorkPage(projectRef, query, "finished");
  const prompts = useAtomValue(projectPromptsAtom(projectRef, canWrite));
  const lead = useOrchestratorArrangement().orchestrators.find(
    (owner) => owner.environmentId === environmentId && owner.projectId === projectId,
  );
  const seen = new Set(open.rows.map((row) => row.threadId));
  const view = workView(
    [...open.rows, ...closed.rows.filter((row) => !seen.has(row.threadId))],
    prompts,
    query,
    m,
  );
  const nodes = workViewNodes(view);
  const current = wide
    ? (nodes.find((node) => node.row.threadId === selected) ?? nodes[0] ?? null)
    : null;
  const context: WorkRowContext = {
    environmentId,
    threadRef: rest.threadRef,
    leadRef: lead,
    actions: useManagedChatActions(environmentId, live),
    unarchive: useUnarchiveTask(environmentId, rest.onNavigate),
    onNavigate: rest.onNavigate,
    selection: wide ? { selected: current?.row.threadId ?? null, select: setSelected } : undefined,
  };
  const searching = query !== "";
  const waitingShown =
    reveal !== "all" && projectTaskGroup(reveal) === "open" && reveal !== "needs-you";
  const loading = open.loading || closed.loading;
  const nothing = nodes.length === 0 && view.answers.length === 0;
  const moreFinished = closed.next || closed.pages.length;

  return (
    <section
      ref={measure}
      aria-label={gt`Project tasks`}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <WorkHeader
        title={title}
        need={view.answerCount}
        shipped={open.shipped}
        onShipped={() => {
          setFinishedOpen(true);
          finishedRef.current?.scrollIntoView({ block: "nearest" });
        }}
        search={{ value: search, set: setSearch, label: gt`Search tasks` }}
        menu={menu}
      />
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "@container min-h-0 overflow-y-auto p-2",
            wide ? "w-[25.75rem] shrink-0 border-border/60 border-e" : "min-w-0 flex-1",
          )}
          aria-busy={open.isPending}
          onKeyDown={(event) => moveWorkFocus(event, context.selection?.select)}
        >
          {!live ? (
            <p
              role="status"
              className="p-2 text-muted-foreground text-sm"
            >{gt`Not connected. This is the last known state.`}</p>
          ) : null}
          <NeedsYou view={view} context={context} />
          <OpenGroup label={gt`Blocked`} nodes={view.blocked} tone="blocked" context={context} />
          <OpenGroup
            label={gt`Working now`}
            nodes={view.working}
            tone="working"
            context={context}
          />
          {open.error ? <LoadError error={open.error} retry={open.refresh} /> : null}
          {view.waitingCount ? (
            <FoldGroup
              key={`waiting:${searching}`}
              label={gt`Waiting`}
              icon={<PauseIcon aria-hidden className="size-3" />}
              count={`${view.waitingCount}${open.next || open.pages.length ? "+" : ""}`}
              digest={view.waitingDigest}
              defaultOpen={searching || waitingShown || view.waitingOpen}
            >
              <ul className="grid min-w-0">
                {view.waiting.map((node) => (
                  <WorkRow key={node.row.threadId} context={context} node={node} />
                ))}
              </ul>
              <Pager page={open} />
            </FoldGroup>
          ) : open.next || open.pages.length ? (
            <Pager page={open} />
          ) : null}
          {view.done.length || view.otherOutcomes.length || closed.error || moreFinished ? (
            <FoldGroup
              ref={finishedRef}
              key={`finished:${searching}`}
              label={gt`Finished`}
              icon={<CheckIcon aria-hidden className="size-3" />}
              finished
              count={pageCount(closed, view.done.length + view.otherOutcomes.length)}
              digest={
                open.shipped
                  ? gt({ context: "tasks shipped today" })`${{ count: open.shipped }} today`
                  : ""
              }
              open={finishedOpen || searching}
              onOpenChange={setFinishedOpen}
            >
              <ul className="grid min-w-0">
                {view.done.map((node) => (
                  <WorkRow key={node.row.threadId} context={context} node={node} tone="finished" />
                ))}
              </ul>
              {view.otherOutcomes.length ? (
                <>
                  <h5 className="ps-9 pe-2 pt-2 pb-0.5 font-medium text-muted-foreground text-xs">
                    {gt`Other outcomes`}
                  </h5>
                  <ul className="grid min-w-0">
                    {view.otherOutcomes.map((node) => (
                      <WorkRow key={node.row.threadId} context={context} node={node} />
                    ))}
                  </ul>
                </>
              ) : null}
              {closed.error ? <LoadError error={closed.error} retry={closed.refresh} /> : null}
              {moreFinished ? <Pager page={closed} /> : null}
            </FoldGroup>
          ) : null}
          {loading && nothing ? (
            <div className="grid justify-center p-4">
              <Spinner />
            </div>
          ) : nothing && !open.error && !closed.error ? (
            searching ? (
              <p role="status" className="p-4 text-center text-muted-foreground text-sm">
                {gt`No results found.`}
              </p>
            ) : (
              <WorkEmpty />
            )
          ) : null}
          {rest.children && !searching ? (
            <div className="mt-3 border-t border-border/60 pt-2">{rest.children}</div>
          ) : null}
        </div>
        {wide ? <WorkPane view={view} node={current} context={context} /> : null}
      </div>
    </section>
  );
}

export function WorkEmpty() {
  const gt = useGT();
  return (
    <Empty role="status">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <InboxIcon aria-hidden />
        </EmptyMedia>
        <EmptyTitle>{gt`No tasks yet`}</EmptyTitle>
        <EmptyDescription>
          {gt`Ask the orchestrator for something. Each thing it takes on shows here, with the agents working on it.`}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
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
  const gt = useGT();
  if (!view.answers.length) return null;
  return (
    <section
      aria-label={gt`Needs you`}
      className="mb-3 rounded-xl bg-warning-surface px-1 pt-2.5 pb-1"
    >
      <h4 className="mb-1 flex items-baseline gap-2 px-2 font-semibold text-sm text-warning-foreground">
        {gt`Needs you`}
        <span className="font-normal text-muted-foreground tabular-nums">{view.answerCount}</span>
      </h4>
      {view.answers.map((answer) => (
        <AnswerBlock key={answer.key} context={contextFor?.(answer) ?? context} answer={answer} />
      ))}
    </section>
  );
}

/** The selected task, beside a wide list. A task with a request shows the request first. */
export function WorkPane({
  view,
  node,
  context,
}: {
  readonly view: Pick<WorkView, "answers">;
  readonly node: WorkNode | null;
  readonly context: WorkRowContext;
}) {
  const gt = useGT();
  const m = useMessages();
  if (!node) return <div className="min-w-0 flex-1" />;
  const { row } = node;
  const at = view.answers.findIndex((answer) =>
    answer.tasks.some((task) => task.threadId === row.threadId),
  );
  const answer = view.answers[at];
  const tone = answer
    ? "text-warning-foreground"
    : row.state === "blocked"
      ? "text-destructive-foreground"
      : row.state === "working"
        ? "text-info-foreground"
        : "text-muted-foreground";
  return (
    <article
      key={row.threadId}
      aria-label={row.title}
      className="grid min-w-0 flex-1 content-start gap-4 overflow-y-auto p-6"
    >
      <header className="grid gap-1">
        <p className={cn("font-medium text-xs", tone)}>
          {answer
            ? view.answers.length > 1
              ? gt`Needs you · ${{ index: at + 1 }} of ${{ total: view.answers.length }}`
              : gt`Needs you`
            : projectWorkStateLabel(row, m)}
        </p>
        <h3 dir="auto" className="wrap-anywhere font-semibold text-lg">
          {row.title}
        </h3>
      </header>
      {answer?.prompts.map((prompt) => (
        <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} pane />
      ))}
      <WorkDetail context={context} node={node} pane />
    </article>
  );
}

function useWorkPage(
  projectRef: ScopedProjectRef,
  query: string,
  group: ProjectTaskGroup,
  shippedSince?: string,
) {
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  // Pages belong to one search. Keeping the list mounted keeps open rows and groups as they were.
  const [position, setPosition] = useState<{
    readonly search: string;
    readonly pages: readonly ProjectTaskCursor[];
  }>({ search: query, pages: [] });
  const pages = position.search === query ? position.pages : [];
  const cursor = pages.at(-1);
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const input = {
    projectId,
    query,
    group,
    ...(cursor ? { cursor } : {}),
    ...(shippedSince && !cursor ? { shippedSince } : {}),
  };
  const { data, isPending, error, refresh } = useEnvironmentQuery(
    live ? orchestratorEnvironment.projectTasks({ environmentId, input }) : null,
    m,
  );
  const page = projectWorkPage(
    environmentId,
    input,
    data ?? null,
    useProjectStandings(),
    useOrchestratorArrangement(),
    canWrite,
  );
  return {
    rows: page.items,
    next: page.nextCursor,
    shipped: data?.shipped,
    pages,
    setPages: (next: readonly ProjectTaskCursor[]) => setPosition({ search: query, pages: next }),
    loading: live && !data && !error,
    isPending,
    error,
    refresh,
  };
}

type WorkPage = ReturnType<typeof useWorkPage>;

/** "40+" while more pages exist; earlier pages count as full. */
const pageCount = (page: WorkPage, shown: number) =>
  `${page.pages.length * 40 + shown}${page.next ? "+" : ""}`;

function LoadError({ error, retry }: { readonly error: string; readonly retry: () => void }) {
  const gt = useGT();
  return (
    <div role="alert" className="space-y-2 p-2 text-destructive-foreground text-sm">
      <p>{error}</p>
      <Button size="xs" variant="outline" onClick={retry}>{gt`Retry`}</Button>
    </div>
  );
}

export function OpenGroup({
  label,
  nodes,
  tone,
  context,
}: {
  readonly label: string;
  readonly nodes: ReadonlyArray<WorkNode>;
  readonly tone: "blocked" | "working";
  readonly context: WorkRowContext;
}) {
  if (!nodes.length) return null;
  return (
    <section aria-label={label} className="mb-3 px-1">
      <h4
        className={cn(
          "mb-0.5 flex items-baseline gap-2 px-2 font-semibold text-sm",
          tone === "blocked" ? "text-destructive-foreground" : "text-info-foreground",
        )}
      >
        {label}
        <span className="font-normal text-muted-foreground tabular-nums">{nodes.length}</span>
      </h4>
      <ul className="grid min-w-0">
        {nodes.map((node) => (
          <WorkRow key={node.row.threadId} context={context} node={node} tone={tone} />
        ))}
      </ul>
    </section>
  );
}

/** A group that folds. Folded, it still says how many it holds and what they are about. */
export function FoldGroup({
  ref,
  label,
  icon,
  count,
  digest,
  finished = false,
  defaultOpen = false,
  open: controlled,
  onOpenChange,
  children,
}: {
  readonly ref?: React.Ref<HTMLElement>;
  readonly label: string;
  readonly icon: ReactNode;
  readonly count: string;
  readonly digest?: string;
  readonly finished?: boolean;
  readonly defaultOpen?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly children: ReactNode;
}) {
  const id = useId();
  const [own, setOwn] = useState(defaultOpen);
  const open = controlled ?? own;
  return (
    <section ref={ref} aria-label={label} className="border-t border-border/60 px-1 py-1">
      <h4>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-start font-medium text-muted-foreground text-sm hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3"
          onClick={() => {
            setOwn(!open);
            onOpenChange?.(!open);
          }}
        >
          <span
            className={cn(
              "grid size-4.5 shrink-0 place-items-center rounded-full",
              finished ? "bg-success-foreground text-background" : "border border-current",
            )}
          >
            {icon}
          </span>
          <span className="shrink-0">{label}</span>
          {count ? <span className="shrink-0 font-normal tabular-nums">{count}</span> : null}
          {digest && (finished || !open) ? (
            <span dir="auto" className="min-w-0 truncate font-normal text-xs">
              {`· ${digest}`}
            </span>
          ) : null}
          <ChevronRightIcon
            aria-hidden
            className={cn("ms-auto size-3.5 shrink-0 rtl:rotate-180", open && "rotate-90")}
          />
        </button>
      </h4>
      {open ? (
        <div id={id} className="pb-1">
          {children}
        </div>
      ) : null}
    </section>
  );
}

function Pager({ page }: { readonly page: WorkPage }) {
  const gt = useGT();
  if (!page.next && !page.pages.length) return null;
  return (
    <div className="flex items-center justify-between px-1 pt-1">
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Previous page`}
        disabled={!page.pages.length}
        onClick={() => page.setPages(page.pages.slice(0, -1))}
      >
        <ChevronLeftIcon aria-hidden className="rtl:rotate-180" />
      </Button>
      <span aria-live="polite" className="text-muted-foreground text-xs tabular-nums">
        {gt`Page ${{ number: page.pages.length + 1 }}`}
      </span>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Next page`}
        disabled={!page.next || page.isPending}
        onClick={() => page.next && page.setPages([...page.pages, page.next])}
      >
        <ChevronRightIcon aria-hidden className="rtl:rotate-180" />
      </Button>
    </div>
  );
}
