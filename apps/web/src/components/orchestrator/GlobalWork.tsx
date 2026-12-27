import { projectWorkPage } from "@t3tools/client-runtime/orchestrator-presentation";
import {
  globalWork,
  type GlobalWorkProject,
  startOfToday,
  type WorkNode,
} from "@t3tools/client-runtime/project-work";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import {
  orchestratorEnvironment,
  useEnvironmentPrompts,
  useOrchestratorArrangement,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { Spinner } from "../ui/spinner";
import { useManagedChatActions } from "./OrchestratorChats";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import {
  moveWorkFocus,
  NeedsYou,
  useTwoPanes,
  WorkEmpty,
  WorkHeader,
  WorkPane,
} from "./ProjectTasksPanel";
import { WorkRow, type WorkRowContext } from "./ProjectWorkRows";
import { useUnarchiveTask } from "./TaskDetails";

/**
 * Work across every project that has an orchestrator, in the project view's rows and words:
 * what needs the user first, then each project with what moves there.
 */
export function GlobalWork({
  threadRef,
  menu,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly menu: ReactNode;
  readonly children?: ReactNode;
}) {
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
  const { data, error } = useEnvironmentQuery(
    live ? orchestratorEnvironment.workOverview({ environmentId, input: { shippedSince } }) : null,
    m,
  );
  const leads = arrangement.orchestrators.filter((lead) => lead.environmentId === environmentId);
  const sent = new Map(data?.projects.map((project) => [project.projectId, project]));
  // Without the overview, as on an older server, each project still lists what this client knows.
  const work = globalWork(
    leads.map(({ projectId }) => {
      const overview = sent.get(projectId);
      const input = { projectId, query: "", group: "open" as const };
      const page = overview ? { items: overview.items, nextCursor: null } : null;
      return {
        projectId,
        rows: projectWorkPage(environmentId, input, page, standings, arrangement, canWrite).items,
        prompts: prompts.get(projectId) ?? [],
        shipped: overview?.shipped ?? 0,
        more: overview?.more ?? false,
      };
    }),
    m,
  );
  const actions = useManagedChatActions(environmentId, live);
  const unarchive = useUnarchiveTask(environmentId);
  const flat = (nodes: ReadonlyArray<WorkNode>): WorkNode[] =>
    nodes.flatMap((node) => [node, ...flat(node.kids)]);
  const nodes = flat([
    ...work.answers.flatMap((answer) => answer.nodes),
    ...work.projects.flatMap((project) => [...project.moving, ...project.waiting]),
  ]);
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
      ? (row) => (
          <span className="ms-2 font-normal text-muted-foreground text-xs">
            {title(row.projectId)}
          </span>
        )
      : undefined,
  });
  const loading = live && !data && !error;
  const nothing = work.answers.length === 0 && work.projects.length === 0;
  return (
    <section
      ref={measure}
      aria-label={gt`Work in all projects`}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <WorkHeader
        title={gt`All projects`}
        need={work.answerCount}
        shipped={work.shipped}
        onShipped={() => useOrchestratorPanelStore.getState().setView(threadRef, "history")}
        menu={menu}
      />
      <div className="flex min-h-0 flex-1">
        <div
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
              context={contextFor(project.projectId)}
            />
          ))}
          {work.quiet.length && !nothing ? (
            <p className="border-border/60 border-t px-3 py-2.5 text-muted-foreground text-xs">
              {gt`Nothing moving in ${{
                projects: work.quiet.flatMap((projectId) => title(projectId) ?? []).join(", "),
              }}`}
            </p>
          ) : null}
          {loading && nothing ? (
            <div className="grid justify-center p-4">
              <Spinner />
            </div>
          ) : nothing ? (
            <WorkEmpty />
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
}: {
  readonly project: GlobalWorkProject;
  readonly context: WorkRowContext;
}) {
  const gt = useGT();
  const entry = useProjects().find(
    ({ id, environmentId }) => id === project.projectId && environmentId === context.environmentId,
  );
  const [waitingOpen, setWaitingOpen] = useState(false);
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
            onClick={() => setWaitingOpen(!waitingOpen)}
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
      {project.more && context.leadRef ? (
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(context.leadRef)}
          className="ms-9 inline-block rounded-sm py-1 text-muted-foreground text-xs underline decoration-muted-foreground/40 underline-offset-3 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt`More in this project`}
        </Link>
      ) : null}
    </section>
  );
}
