import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  globalWork,
  globalWorkNodes,
  initialWorkBrowse,
  overviewInput,
  toggleWorkProject,
  type WorkFilter,
  type GlobalWorkProject,
  startOfToday,
} from "@t3tools/client-runtime/project-work";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { CheckCircle2Icon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import {
  orchestratorEnvironment,
  useEnvironmentPrompts,
  useCanReadProjectTasks,
  useOrchestratorArrangement,
  useProjectStandings,
} from "../../state/orchestrators";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { useManagedChatActions } from "./OrchestratorChats";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import {
  moveWorkFocus,
  LoadError,
  Pager,
  NeedsYou,
  useTwoPanes,
  WorkEmpty,
  WorkHeader,
  WorkPane,
} from "./ProjectTasksPanel";
import { WorkRow, type WorkRowContext } from "./ProjectWorkRows";
import { useUnarchiveTask } from "./TaskDetails";

interface GlobalWorkProps {
  readonly threadRef: ScopedThreadRef;
  readonly menu: ReactNode;
  readonly children?: ReactNode;
}

export function GlobalWork(props: GlobalWorkProps) {
  const gt = useGT();
  const destination = useOrchestratorPanelStore(
    (state) => state.workByThreadKey[threadKey(props.threadRef)],
  );
  const available = useCanReadProjectTasks(props.threadRef.environmentId);
  if (!available)
    return (
      <p
        role="status"
        className="p-4 text-sm text-muted-foreground"
      >{gt`Project tasks are unavailable.`}</p>
    );
  return (
    <GlobalList
      key={`${threadKey(props.threadRef)}:${destination?.revision ?? 0}`}
      {...props}
      reveal={destination?.filter ?? "all"}
    />
  );
}

function GlobalList({
  threadRef,
  menu,
  children,
  reveal,
}: GlobalWorkProps & { readonly reveal: WorkFilter }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const arrangement = useOrchestratorArrangement();
  const standings = useProjectStandings();
  const prompts = useEnvironmentPrompts(environmentId, canWrite);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [wide, measure] = useTwoPanes();
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const shippedSince = startOfToday(Date.parse(`${useNowMinute()}:00.000Z`));
  const [browse, setBrowse] = useState({ ...initialWorkBrowse, filter: reveal });
  const [expanded, setExpanded] = useState<ReadonlySet<ProjectId>>(() => new Set());
  const query = useDebouncedValue(browse.query.trim(), 180);
  const input = overviewInput({ ...browse, query }, shippedSince);
  const supported = arrangement.globalByEnvironmentId.get(environmentId)?.workOverview === true;
  const { data, error, refresh, isPending } = useEnvironmentQuery(
    live && supported ? orchestratorEnvironment.workOverview({ environmentId, input }) : null,
    m,
  );
  const leads = arrangement.orchestrators.filter((lead) => lead.environmentId === environmentId);
  const work = globalWork(
    {
      environmentId,
      input,
      projectIds: projects.map(({ id }) => id),
      data,
      standings,
      arrangement,
      canWrite,
      prompts,
    },
    m,
  );
  const reset = (filter: WorkFilter, query = "") => {
    setBrowse({ filter, query, pages: [] });
    setSelected(null);
  };
  const actions = useManagedChatActions(environmentId, live);
  const unarchive = useUnarchiveTask(environmentId);
  const nodes = globalWorkNodes(work, expanded);
  const current = wide
    ? (nodes.find((node) => node.row.threadId === selected) ?? nodes[0] ?? null)
    : null;
  const title = (projectId: ProjectId) => projects.find(({ id }) => id === projectId)?.title;
  const contextFor = (projectId: ProjectId, tagged = false): WorkRowContext => ({
    environmentId,
    threadRef,
    leadRef: leads.find((lead) => lead.projectId === projectId),
    actions,
    unarchive,
    onNavigate: undefined,
    selection: wide ? { selected: current?.row.threadId ?? null, select: setSelected } : undefined,
    projectTag: tagged
      ? (row) => {
          const project = projects.find(({ id }) => id === row.projectId);
          return project ? (
            <SharedTooltipTrigger
              label={project.title}
              render={<span className="inline-flex shrink-0 items-center" />}
            >
              <ProjectFavicon project={project} className="size-4" />
              <span className="sr-only">{project.title}</span>
            </SharedTooltipTrigger>
          ) : undefined;
        }
      : undefined,
  });
  const loading = live && supported && !data && !error;
  const nothing =
    work.answers.length === 0 &&
    work.projects.length === 0 &&
    !work.nextCursor &&
    !browse.pages.length;
  const filtered = !!query || browse.filter !== "all";
  return (
    <section
      ref={measure}
      aria-label={gt`Work in all projects`}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <WorkHeader
        key={browse.filter}
        title={gt`All projects`}
        filter={browse.filter}
        complete={live && work.complete && !error}
        onBack={() => reset("all")}
        search={{
          value: browse.query,
          set: (value) => reset(browse.filter, value),
          label: gt`Search tasks`,
        }}
        need={work.answerCount}
        shipped={work.shipped}
        onShipped={browse.filter === "shipped" ? undefined : () => reset("shipped")}
        menu={menu}
      />
      <div className="flex min-h-0 flex-1">
        <div
          aria-busy={isPending}
          className={cn(
            "@container min-h-0 overflow-y-auto p-2",
            wide ? "w-[25.75rem] shrink-0 border-border/60 border-e" : "min-w-0 flex-1",
          )}
          onKeyDown={(event) => moveWorkFocus(event, wide ? setSelected : undefined)}
        >
          {!live ? (
            <p
              role="status"
              className="p-2 text-muted-foreground text-sm"
            >{gt`Not connected. This is the last known state.`}</p>
          ) : null}
          {live && !supported ? (
            <p role="status" className="p-2 text-muted-foreground text-sm">
              {gt`This server only shows work available on this device. Update the server to see all work.`}
            </p>
          ) : null}
          {error ? <LoadError error={error} retry={refresh} /> : null}
          <NeedsYou
            view={work}
            context={contextFor(leads[0]?.projectId ?? ("" as ProjectId), true)}
            contextFor={(answer) => {
              const projectId = answer.tasks[0]?.projectId;
              return contextFor(projectId ?? ("" as ProjectId), true);
            }}
          />
          {work.projects.map((project) => (
            <ProjectBlock
              key={project.projectId}
              project={project}
              waitingOpen={expanded.has(project.projectId)}
              toggle={() => setExpanded(toggleWorkProject(expanded, project.projectId))}
              context={contextFor(project.projectId)}
            />
          ))}
          <Pager
            page={{
              pages: browse.pages,
              next: work.nextCursor,
              isPending,
              setPages: (pages) => {
                setBrowse({ ...browse, pages });
                setSelected(null);
              },
            }}
          />
          {work.quiet.length && !nothing && !error ? (
            <p className="border-border/60 border-t px-3 py-2.5 text-muted-foreground text-xs">
              {gt`Nothing moving in ${{
                projects: work.quiet.flatMap((projectId) => title(projectId) ?? []).join(", "),
              }}`}
            </p>
          ) : null}
          {!filtered && data && !error && !nothing ? (
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-2 rounded-md border-border/60 border-t p-3 text-start text-muted-foreground text-sm hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={() => reset("finished-today")}
            >
              <CheckCircle2Icon aria-hidden className="size-4 text-success-foreground" />
              {gt`Finished today`}
              <ChevronRightIcon aria-hidden className="ms-auto size-3.5 rtl:rotate-180" />
            </button>
          ) : null}
          {loading && nothing ? (
            <div className="grid justify-center p-4">
              <Spinner />
            </div>
          ) : nothing && data && !error ? (
            filtered ? (
              <p
                role="status"
                className="p-4 text-center text-muted-foreground text-sm"
              >{gt`No results found.`}</p>
            ) : (
              <WorkEmpty />
            )
          ) : null}
          {children ? <div className="mt-3 border-t border-border/60 pt-2">{children}</div> : null}
        </div>
        {wide ? (
          <WorkPane
            view={work}
            node={current}
            context={contextFor(current?.row.projectId ?? ("" as ProjectId))}
          />
        ) : null}
      </div>
    </section>
  );
}

function ProjectBlock({
  project,
  context,
  waitingOpen,
  toggle,
}: {
  readonly project: GlobalWorkProject;
  readonly waitingOpen: boolean;
  readonly toggle: () => void;
  readonly context: WorkRowContext;
}) {
  const gt = useGT();
  const entry = useProjects().find(
    ({ id, environmentId }) => id === project.projectId && environmentId === context.environmentId,
  );
  const name = entry?.title ?? project.projectId;
  return (
    <section
      aria-label={name}
      className="border-border/60 border-t px-1 pt-2.5 pb-1.5 first:border-t-0"
    >
      <h4 className="mb-0.5 flex min-w-0 items-center gap-2 px-2 text-sm">
        {entry ? <ProjectFavicon project={entry} className="size-4" /> : null}
        {context.leadRef ? (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(context.leadRef)}
            dir="auto"
            className="min-w-0 truncate rounded-sm font-semibold outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {name}
          </Link>
        ) : (
          <span dir="auto" className="min-w-0 truncate font-semibold">
            {name}
          </span>
        )}
        {project.shipped ? (
          <span className="ms-auto shrink-0 text-muted-foreground text-xs">
            {gt`${{ count: project.shipped }} shipped today`}
          </span>
        ) : null}
      </h4>
      <ul className="grid min-w-0">
        {project.moving.map((node) => (
          <WorkRow key={node.row.threadId} context={context} node={node} />
        ))}
      </ul>
      {project.waitingCount ? (
        <>
          <button
            type="button"
            aria-expanded={waitingOpen}
            className="flex w-full cursor-pointer items-center gap-1 rounded-md py-1.5 ps-9 pe-2 text-start text-muted-foreground text-xs hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3"
            onClick={toggle}
          >
            <span dir="auto" className="min-w-0 truncate">
              {project.waitingDigest
                ? gt`${{ count: project.waitingCount }} waiting: ${{ reasons: project.waitingDigest }}`
                : gt`${{ count: project.waitingCount }} waiting`}
            </span>
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3 shrink-0 rtl:rotate-180", waitingOpen && "rotate-90")}
            />
          </button>
          {waitingOpen ? (
            <ul className="grid min-w-0">
              {project.waiting.map((node) => (
                <WorkRow key={node.row.threadId} context={context} node={node} />
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      {project.finished.length ? (
        <ul className="grid min-w-0" aria-label={gt`Finished`}>
          {project.finished.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
