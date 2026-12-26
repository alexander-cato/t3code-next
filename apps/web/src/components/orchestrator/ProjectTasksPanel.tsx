import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  PROJECT_TASK_STATES,
  projectTaskStateLabel,
  projectWorkPage,
  type ProjectWorkRow,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { projectWorkSections } from "@t3tools/client-runtime/project-work";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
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
  ListFilterIcon,
  PauseIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { useManagedChatActions } from "./OrchestratorChats";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { AnswerBlock, WorkRow, type WorkRowContext, type WorkTone } from "./ProjectWorkRows";
import { useUnarchiveTask } from "./TaskDetails";

interface PanelProps {
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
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
      initialState={destination?.filter ?? "all"}
    />
  );
}

function ProjectTasks({
  projectRef,
  initialState,
  ...rest
}: PanelProps & { readonly initialState: ProjectTaskState | "all" }) {
  const gt = useGT();
  const m = useMessages();
  const project = useProject(projectRef);
  const environments = useEnvironmentIdentities();
  const environment =
    environments.length > 1
      ? environments.find(({ environmentId }) => environmentId === projectRef.environmentId)?.label
      : undefined;
  const title = [project?.title, environment].filter(Boolean).join(" · ") || gt`Project tasks`;
  const searchRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const searchId = useId();
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim(), 180);
  const [state, setState] = useState(initialState);
  const filter = state === "all" ? gt`All states` : projectTaskStateLabel(state, m);
  const closeSearch = () => {
    setSearch("");
    setSearching(false);
    toggleRef.current?.focus();
  };
  return (
    <section aria-label={gt`Project tasks`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="grid grid-cols-1 gap-1.5 border-b border-border/60 p-2">
        <div className="flex items-center gap-1 ps-1">
          <h3 dir="auto" className="min-w-0 flex-1 wrap-anywhere text-sm font-medium">
            {title}
          </h3>
          <Menu>
            <MenuTrigger
              aria-label={gt`Task status`}
              aria-description={filter}
              render={<Button size="xs" variant={state === "all" ? "ghost-muted" : "secondary"} />}
            >
              <ListFilterIcon aria-hidden />
              {filter}
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuRadioGroup value={state} onValueChange={setState}>
                <MenuRadioItem value="all" closeOnClick>{gt`All states`}</MenuRadioItem>
                {PROJECT_TASK_STATES.map((value) => (
                  <MenuRadioItem key={value} value={value} closeOnClick>
                    {projectTaskStateLabel(value, m)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          <Button
            ref={toggleRef}
            size="icon-xs"
            variant={searching || search ? "secondary" : "ghost-muted"}
            aria-label={gt`Search tasks`}
            aria-expanded={searching || search !== ""}
            aria-controls={searchId}
            onClick={() => (searching ? closeSearch() : setSearching(true))}
          >
            <SearchIcon aria-hidden />
          </Button>
        </div>
        {searching || search ? (
          <InputGroup id={searchId}>
            <InputGroupInput
              ref={searchRef}
              autoFocus
              type="search"
              size="sm"
              aria-label={gt`Search tasks`}
              placeholder={gt`Search tasks`}
              maxLength={256}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                closeSearch();
              }}
            />
            {search ? (
              <InputGroupAddon align="inline-end">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Clear search`}
                  onClick={() => {
                    setSearch("");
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
      <TaskResults projectRef={projectRef} query={query} state={state} {...rest} />
    </section>
  );
}

function useWorkPage(
  projectRef: ScopedProjectRef,
  query: string,
  state: ProjectTaskState | "all",
  group: ProjectTaskGroup,
) {
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  const enabled = state === "all" || projectTaskGroup(state) === group;
  // Pages belong to one search. Keeping the list mounted keeps open rows and groups as they were.
  const search = JSON.stringify([state, query]);
  const [position, setPosition] = useState<{
    readonly search: string;
    readonly pages: readonly ProjectTaskCursor[];
  }>({ search, pages: [] });
  const pages = position.search === search ? position.pages : [];
  const cursor = pages.at(-1);
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const input = {
    projectId,
    query,
    ...(state === "all" ? { group } : { state }),
    ...(cursor ? { cursor } : {}),
  };
  const { data, isPending, error, refresh } = useEnvironmentQuery(
    live && enabled ? orchestratorEnvironment.projectTasks({ environmentId, input }) : null,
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
    enabled,
    rows: enabled ? page.items : [],
    next: enabled ? page.nextCursor : null,
    pages,
    setPages: (next: readonly ProjectTaskCursor[]) => setPosition({ search, pages: next }),
    loading: live && enabled && !data && !error,
    isPending,
    error,
    refresh,
  };
}

type WorkPage = ReturnType<typeof useWorkPage>;

/** "40+" while more pages exist; earlier pages count as full. */
const pageCount = (page: WorkPage, shown: number) =>
  `${page.pages.length * 40 + shown}${page.next ? "+" : ""}`;

function TaskResults({
  threadRef,
  children,
  footer,
  projectRef,
  onNavigate,
  query,
  state,
}: PanelProps & { readonly query: string; readonly state: ProjectTaskState | "all" }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const open = useWorkPage(projectRef, query, state, "open");
  const closed = useWorkPage(projectRef, query, state, "finished");
  const prompts = useAtomValue(projectPromptsAtom(projectRef, canWrite));
  const arrangement = useOrchestratorArrangement();
  const lead = arrangement.orchestrators.find(
    (owner) => owner.environmentId === environmentId && owner.projectId === projectId,
  );
  const context: WorkRowContext = {
    environmentId,
    threadRef,
    leadRef: lead,
    actions: useManagedChatActions(environmentId, live),
    unarchive: useUnarchiveTask(environmentId, onNavigate),
    onNavigate,
  };
  const seen = new Set(open.rows.map((row) => row.threadId));
  const sections = projectWorkSections(
    [...open.rows, ...closed.rows.filter((row) => !seen.has(row.threadId))],
    prompts,
    state,
    query,
    m,
  );
  const reveal = query !== "" || state !== "all";
  const empty =
    sections.answers.length +
      sections.blocked.length +
      sections.working.length +
      sections.waitingCount +
      sections.finished.length ===
    0;
  const loading = open.loading || closed.loading;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2" aria-busy={open.isPending}>
      {!live ? (
        <p
          role="status"
          className="p-2 text-muted-foreground text-sm"
        >{gt`Not connected. This is the last known state.`}</p>
      ) : null}
      {sections.answers.length ? (
        <section
          aria-label={gt`Needs your answer`}
          className="mb-3 rounded-xl bg-warning-surface px-1 pt-2.5 pb-1"
        >
          <h4 className="mb-1 flex items-baseline gap-2 px-2 font-semibold text-sm text-warning-foreground">
            {gt`Needs your answer`}
            <span className="font-normal text-muted-foreground tabular-nums">
              {sections.answerCount}
            </span>
          </h4>
          {sections.answers.map((answer) => (
            <AnswerBlock key={answer.key} context={context} answer={answer} />
          ))}
        </section>
      ) : null}
      <OpenGroup
        label={gt`Blocked`}
        rows={sections.blocked}
        tone="blocked"
        count={String(sections.blocked.length)}
        context={context}
        agentLine
      />
      <OpenGroup
        label={gt`Working now`}
        rows={sections.working}
        tone="working"
        count={String(sections.working.length)}
        context={context}
        agentLine
      />
      {open.error ? <LoadError error={open.error} retry={open.refresh} /> : null}
      {sections.waitingCount ? (
        <FoldGroup
          label={gt`Waiting`}
          icon={<PauseIcon aria-hidden className="size-3" />}
          count={`${sections.waitingCount}${open.next || open.pages.length ? "+" : ""}`}
          reveal={reveal}
        >
          {sections.waiting.map((group) => (
            <div key={group.key}>
              <h5 className="flex items-baseline gap-2 ps-10 pe-2 pt-2 pb-0.5 font-medium text-muted-foreground text-xs">
                <span className="wrap-anywhere">{group.label}</span>
                <span className="font-normal tabular-nums">{group.rows.length}</span>
              </h5>
              <ul className="grid min-w-0">
                {group.rows.map((row) => (
                  <WorkRow key={row.threadId} context={context} row={row} tone="waiting" />
                ))}
              </ul>
            </div>
          ))}
          <Pager page={open} />
        </FoldGroup>
      ) : open.next || open.pages.length ? (
        <Pager page={open} />
      ) : null}
      {closed.enabled &&
      (sections.finished.length || closed.error || closed.next || closed.pages.length) ? (
        <FoldGroup
          label={gt`Finished`}
          icon={<CheckIcon aria-hidden className="size-3" />}
          finished
          count={pageCount(closed, sections.finished.length)}
          reveal={reveal}
        >
          <ul className="grid min-w-0">
            {sections.finished.map((row) => (
              <WorkRow key={row.threadId} context={context} row={row} tone="finished" />
            ))}
          </ul>
          {closed.error ? <LoadError error={closed.error} retry={closed.refresh} /> : null}
          <Pager page={closed} />
        </FoldGroup>
      ) : null}
      {loading && empty ? (
        <div className="grid justify-center p-4">
          <Spinner />
        </div>
      ) : empty && !open.error && !closed.error ? (
        <p role="status" className="p-4 text-center text-muted-foreground text-sm">
          {query || state !== "all" ? gt`No results found.` : gt`No tasks yet.`}
        </p>
      ) : null}
      {children && !query && state === "all" ? (
        <div className="mt-3 border-t border-border/60 pt-2">{children}</div>
      ) : null}
      {live ? footer : null}
    </div>
  );
}

function LoadError({ error, retry }: { readonly error: string; readonly retry: () => void }) {
  const gt = useGT();
  return (
    <div role="alert" className="space-y-2 p-2 text-destructive-foreground text-sm">
      <p>{error}</p>
      <Button size="xs" variant="outline" onClick={retry}>{gt`Retry`}</Button>
    </div>
  );
}

function OpenGroup({
  label,
  rows,
  tone,
  count,
  context,
  agentLine = false,
}: {
  readonly label: string;
  readonly rows: ReadonlyArray<ProjectWorkRow>;
  readonly tone: WorkTone;
  readonly count: string;
  readonly context: WorkRowContext;
  readonly agentLine?: boolean;
}) {
  if (!rows.length) return null;
  return (
    <section aria-label={label} className="mb-3 px-1">
      <h4
        className={cn(
          "mb-0.5 flex items-baseline gap-2 px-2 font-semibold text-sm",
          tone === "blocked" ? "text-destructive-foreground" : "text-info-foreground",
        )}
      >
        {label}
        <span className="font-normal text-muted-foreground tabular-nums">{count}</span>
      </h4>
      <ul className="grid min-w-0">
        {rows.map((row) => (
          <WorkRow
            key={row.threadId}
            context={context}
            row={row}
            tone={tone}
            agentLine={agentLine}
          />
        ))}
      </ul>
    </section>
  );
}

/** Collapsed until opened. A search or a state filter shows its rows, then it collapses again. */
function FoldGroup({
  label,
  icon,
  count,
  reveal,
  finished = false,
  children,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly count: string;
  readonly reveal: boolean;
  readonly finished?: boolean;
  readonly children: ReactNode;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const open = reveal ? !hidden : expanded;
  return (
    <section aria-label={label} className="border-t border-border/60 px-1 py-1">
      <h4>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-start font-medium text-muted-foreground text-sm hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3"
          onClick={() => (reveal ? setHidden(open) : setExpanded(!open))}
        >
          <span
            className={cn(
              "grid size-4.5 shrink-0 place-items-center rounded-full",
              finished ? "bg-success-foreground text-background" : "border border-current",
            )}
          >
            {icon}
          </span>
          <span className="min-w-0">{label}</span>{" "}
          <span className="font-normal tabular-nums">{count}</span>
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
