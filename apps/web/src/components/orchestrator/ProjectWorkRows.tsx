import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  assignmentChat,
  type ProjectWorkRow,
  taskStageName,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  taskStageMark,
  type TaskStageMark,
  type WorkAnswer,
  workAgents,
  workFact,
  type WorkFactContext,
  type WorkNode,
  type WorkPrompt,
  workSummary,
} from "@t3tools/client-runtime/project-work";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { type ReactNode, useId, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";

import { cn } from "../../lib/utils";
import { deriveProviderEntriesByEnvironment } from "../../providerInstances";
import { setOrchestratorAgents } from "../../orchestratorActions";
import { useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ApprovalCard } from "../chat/ChildThreadApprovals";
import { ProviderInstanceIcon, providerTextColor } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { QuestionAnswer } from "./NextActions";
import {
  ChatPullRequestChip,
  ManagedChatControls,
  OrchestratorRequestAction,
  useManagedChatActions,
  useOrchestratorChatTrigger,
} from "./OrchestratorChats";
import { WorkDependencies } from "./OrchestratorWork";
import { openWork } from "./orchestratorPanelStore";
import { TaskEvidence, UnarchiveTaskButton, type useUnarchiveTask } from "./TaskDetails";
import { chatPullRequestPill } from "./orchestratorWorkspace.logic";

/** Each group's color. The circle's fill is the task's stage. */
export type WorkTone = "need" | "working" | "waiting" | "blocked" | "finished";

const TONE_CLASS: Record<WorkTone, string> = {
  need: "text-warning-foreground",
  working: "text-info-foreground",
  waiting: "text-muted-foreground",
  blocked: "text-destructive-foreground",
  finished: "text-success-foreground",
};

const FILL = { 1: 0.25, 2: 0.5, 3: 0.75 } as const;
const INNER = 2.5;

/** A quarter per stage up to testing, a full disc in review, and a tick once done. */
function StageMark({
  mark,
  tone,
  label,
  turning = false,
}: {
  readonly mark: TaskStageMark;
  readonly tone: WorkTone;
  readonly label: string | undefined;
  /** An agent is at work on it now. One arc turns around the mark while it is on screen. */
  readonly turning?: boolean;
}) {
  const circumference = 2 * Math.PI * INNER;
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      className={cn("mt-px size-4.5 shrink-0", TONE_CLASS[tone])}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {turning && mark !== "done" ? (
        <circle
          ref={observeVisibleAnimation}
          cx="9"
          cy="9"
          r="7.25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="11 34.55"
          className="work-turning motion-reduce:hidden"
        />
      ) : null}
      {mark === "done" ? (
        <>
          <circle cx="9" cy="9" r="8" fill="currentColor" />
          <path
            d="m5.6 9.3 2.3 2.3 4.6-4.9"
            className="stroke-background"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <circle
            cx="9"
            cy="9"
            r="7.25"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray={mark === "none" ? "2.6 1.955" : undefined}
            className={turning ? "motion-safe:opacity-30" : undefined}
          />
          {mark === "full" ? <circle cx="9" cy="9" r="5" fill="currentColor" /> : null}
          {typeof mark === "number" ? (
            <circle
              cx="9"
              cy="9"
              r={INNER}
              stroke="currentColor"
              strokeWidth={INNER * 2}
              strokeDasharray={`${circumference * FILL[mark]} ${circumference}`}
              transform="rotate(-90 9 9)"
            />
          ) : null}
        </>
      )}
    </svg>
  );
}

// Instance ids repeat across environments, so the lookup stays per environment.
const providerEntriesAtom = Atom.make((get) => {
  const providers = get(environmentPresentations.providersByEnvironmentAtom);
  return deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([id, config]) => [id, providers.get(id) ?? [], config.settings] as const,
    ),
  );
});

function useAgent(environmentId: EnvironmentId, instanceId: ProviderInstanceId | undefined) {
  const entries = useAtomValue(providerEntriesAtom);
  if (instanceId === undefined) return null;
  const entry = entries.get(environmentId)?.get(instanceId);
  return entry
    ? {
        driverKind: entry.driverKind,
        displayName: entry.displayName,
        acpRegistryAgentId: entry.acpRegistryAgentId,
        acpRegistryIconUrl: entry.acpRegistryIconUrl,
      }
    : null;
}

function AgentLogo({
  environmentId,
  instanceId,
  brand = false,
  named = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly brand?: boolean;
  /** With its name beside it. Otherwise the name is only for screen readers. */
  readonly named?: boolean;
}) {
  const agent = useAgent(environmentId, instanceId);
  const name = agent?.displayName ?? instanceId;
  const color = brand && agent ? providerTextColor(agent.driverKind) : null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {agent ? (
        <span
          className={cn("inline-flex", color?.className, !brand && "opacity-72 grayscale")}
          style={color?.style}
        >
          <ProviderInstanceIcon
            driverKind={agent.driverKind}
            displayName={name}
            acpRegistryAgentId={agent.acpRegistryAgentId}
            acpRegistryIconUrl={agent.acpRegistryIconUrl}
            size="compact"
          />
        </span>
      ) : null}
      {named || !agent ? <span>{name}</span> : <span className="sr-only">{name}</span>}
    </span>
  );
}

function useTaskStages(environmentId: EnvironmentId, row: ProjectWorkRow) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return resolveTaskStages(
    resolveProjectSettings(settings ?? DEFAULT_SERVER_SETTINGS, row.projectId).settings.taskStages,
  );
}

export interface WorkRowContext {
  readonly environmentId: EnvironmentId;
  /** The panel's chat. Without one, as in a dialog, opening a chat leaves the list. */
  readonly threadRef: ScopedThreadRef | undefined;
  readonly leadRef: ScopedThreadRef | undefined;
  readonly actions: ReturnType<typeof useManagedChatActions>;
  readonly unarchive: ReturnType<typeof useUnarchiveTask>;
  readonly onNavigate: (() => void) | undefined;
  /** Beside the list there is a pane: a row selects its task there and nothing opens under it. */
  readonly selection?:
    | { readonly selected: ThreadId | null; readonly select: (threadId: ThreadId) => void }
    | undefined;
  /** Names the row's project, where the list spans several. */
  readonly projectTag?: ((row: ProjectWorkRow) => ReactNode) | undefined;
}

/** What a row's fact is worded from. The minute tick keeps elapsed times current. */
function useWorkFactContext(environmentId: EnvironmentId): WorkFactContext {
  const m = useMessages();
  const entries = useAtomValue(providerEntriesAtom).get(environmentId);
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  return { m, now, agentName: (agent) => entries?.get(agent)?.displayName };
}

function OpenChat({
  context,
  row,
  shell,
  className,
  children,
  label,
}: {
  readonly context: WorkRowContext;
  readonly row: ProjectWorkRow;
  readonly shell: EnvironmentThreadShell | null;
  readonly className: string;
  readonly children: ReactNode;
  readonly label?: string | undefined;
}) {
  const ref = scopeThreadRef(
    context.environmentId,
    row.queuedLaunch ? row.ownerThreadId : row.threadId,
  );
  if (context.threadRef && shell)
    return (
      <PanelChatButton hostRef={context.threadRef} target={ref} className={className} label={label}>
        {children}
      </PanelChatButton>
    );
  return (
    <Link
      className={className}
      aria-label={label}
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (row.queuedLaunch) openWork(ref, "hub", row.state);
        context.onNavigate?.();
      }}
    >
      {children}
    </Link>
  );
}

function PanelChatButton({
  hostRef,
  target,
  className,
  label,
  children,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly target: ScopedThreadRef;
  readonly className: string;
  readonly label: string | undefined;
  readonly children: ReactNode;
}) {
  const trigger = useOrchestratorChatTrigger(hostRef, target);
  return (
    <button type="button" className={className} aria-label={label} {...trigger}>
      {children}
    </button>
  );
}

const linkClass =
  "rounded-sm px-1.5 py-0.5 underline decoration-muted-foreground/40 underline-offset-3 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const TONE_BY_STATE = {
  "needs-you": "need",
  blocked: "blocked",
  working: "working",
  complete: "finished",
} as const satisfies Partial<Record<ProjectWorkRow["state"], WorkTone>>;

const rowTone = (row: ProjectWorkRow): WorkTone =>
  row.state in TONE_BY_STATE ? TONE_BY_STATE[row.state as keyof typeof TONE_BY_STATE] : "waiting";

/** One task: its stage, its title, the one fact about it and its agents. Chains hang under it. */
export function WorkRow({
  context,
  node,
  tone: given,
}: {
  readonly context: WorkRowContext;
  readonly node: WorkNode;
  readonly tone?: WorkTone;
}) {
  const tone = given ?? rowTone(node.row);
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const [opened, setOpened] = useState(false);
  const { row } = node;
  const { environmentId, selection } = context;
  const stages = useTaskStages(environmentId, row);
  const fact = workFact(node, useWorkFactContext(environmentId));
  const stage = row.stage
    ? (row.stageLabel ?? taskStageName({ key: row.stage }, m, row.delivery === "merged"))
    : undefined;
  const selected = selection?.selected === row.threadId;
  const open = !selection && opened;
  const lively = tone === "working" || tone === "need" || tone === "blocked";
  const agents = workAgents(node, m).filter((agent) => agent.agent !== undefined);
  return (
    <li className="min-w-0">
      <button
        type="button"
        data-work-row={row.threadId}
        {...(selection
          ? { "aria-current": selected ? ("true" as const) : undefined }
          : { "aria-expanded": open, "aria-controls": id })}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3",
          selected && "bg-accent hover:bg-accent",
        )}
        onClick={() => (selection ? selection.select(row.threadId) : setOpened(!opened))}
      >
        <StageMark
          mark={taskStageMark(row, stages)}
          tone={tone}
          label={stage ?? gt`No stage reported`}
          turning={row.state === "working"}
        />
        <span
          className={cn(
            "flex min-w-0 flex-1 gap-x-3 gap-y-0.5",
            // A narrow list gives the title the whole line. A chained row's word stays beside it.
            node.follows
              ? "items-baseline"
              : "flex-col @min-[21rem]:flex-row @min-[21rem]:items-baseline",
          )}
        >
          <span
            dir="auto"
            className={cn("min-w-0 flex-1 wrap-anywhere", tone === "need" && "font-semibold")}
          >
            {row.title}
            {context.projectTag?.(row)}
          </span>
          {fact || agents.length ? (
            <span className="flex shrink-0 items-center gap-2 text-muted-foreground text-xs">
              {fact ? (
                <span
                  dir="auto"
                  className={cn(
                    "max-w-56 truncate tabular-nums",
                    fact.bad && "text-destructive-foreground",
                  )}
                >
                  {fact.text}
                </span>
              ) : null}
              {agents.length ? (
                <span className="flex items-center gap-1">
                  {agents.map((agent) => (
                    <AgentLogo
                      key={agent.key}
                      environmentId={environmentId}
                      instanceId={agent.agent!}
                      brand={lively || agent.active}
                    />
                  ))}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
      </button>
      {open ? (
        <div id={id} className="ps-8 pe-2 pb-2">
          <WorkDetail context={context} node={node} />
        </div>
      ) : null}
      {node.kids.length ? (
        <ul className="ms-[1.0625rem] grid min-w-0 border-border border-s ps-1.5">
          {node.kids.map((kid) => (
            <WorkRow key={kid.row.threadId} context={context} node={kid} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** The well-known path a task takes, with the stage it has reached. Hidden until one is reported. */
function StageTrack({
  environmentId,
  row,
}: {
  readonly environmentId: EnvironmentId;
  readonly row: ProjectWorkRow;
}) {
  const gt = useGT();
  const m = useMessages();
  // Waiting in a queue and a release are not steps every task takes, so they show only when reached.
  const stages = useTaskStages(environmentId, row).filter(
    ({ key }) => key === row.stage || (key !== "queued" && key !== "released"),
  );
  const at = stages.findIndex(({ key }) => key === row.stage);
  if (at < 0) return null;
  const done = row.state === "complete" || row.state === "archived";
  return (
    <ol aria-label={gt`Progress`} className="flex min-w-0 flex-wrap gap-x-1 gap-y-1.5">
      {stages.map((stage, index) => {
        const reached = index < at || (done && index === at);
        const current = index === at && !done;
        return (
          <li
            key={stage.key}
            aria-current={current ? "step" : undefined}
            className={cn(
              "flex min-w-14 flex-1 flex-col gap-1 text-xs",
              current ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "h-1 rounded-full",
                reached ? "bg-success-foreground" : current ? "bg-info-foreground" : "bg-border",
              )}
            />
            <span className="truncate">
              {taskStageName(stage, m, stage.key === "done" && row.delivery === "merged")}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Everything about one task that its row leaves out: where it stands in a sentence, its stages, the
 * agents on it and the ways into its chat. Under the row in a narrow list, in the pane beside a
 * wide one.
 */
export function WorkDetail({
  context,
  node,
  pane = false,
}: {
  readonly context: WorkRowContext;
  readonly node: WorkNode;
  readonly pane?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { row } = node;
  const { environmentId } = context;
  const ref = scopeThreadRef(environmentId, row.threadId);
  const shell = useQuietThreadShell(row.queuedLaunch || row.archived ? null : ref);
  const facts = useWorkFactContext(environmentId);
  const summary = workSummary(node, facts);
  const agents = workAgents(node, m);
  const earlier = (row.agents ?? []).slice(1);
  const pr =
    context.threadRef && shell ? chatPullRequestPill(assignmentChat(shell, row.task)) : null;
  const owner =
    !row.userStarted && row.ownerTitle && row.ownerThreadId !== row.threadId
      ? gt`Managed by ${{ orchestrator: row.ownerTitle }}`
      : null;
  return (
    <div className={cn("grid min-w-0 gap-3 text-sm", pane ? "gap-5" : "pt-1 text-xs")}>
      {summary ? (
        <p dir="auto" className="wrap-anywhere text-muted-foreground">
          {summary}
        </p>
      ) : null}
      <StageTrack environmentId={environmentId} row={row} />
      {agents.some((agent) => agent.agent !== undefined) ? (
        <section className="grid min-w-0 gap-1.5">
          {pane ? (
            <h4 className="font-medium text-muted-foreground text-xs">{gt`Agents`}</h4>
          ) : null}
          <ul className="grid min-w-0 gap-1">
            {agents.map((agent) =>
              agent.agent === undefined ? null : (
                <li key={agent.key} className="flex min-w-0 flex-wrap items-center gap-x-2">
                  <AgentLogo
                    environmentId={environmentId}
                    instanceId={agent.agent}
                    brand={agent.active}
                    named
                  />
                  <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">
                    {agent.what}
                  </span>
                  {agent.key === row.threadId ? null : (
                    <HelperChat context={context} threadId={agent.threadId} />
                  )}
                </li>
              ),
            )}
          </ul>
          {earlier.length ? (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
              <span>{gt({ context: "agents that worked on a task before" })`Earlier`}</span>
              {earlier.map((agent) => (
                <AgentLogo key={agent} environmentId={environmentId} instanceId={agent} named />
              ))}
            </p>
          ) : null}
        </section>
      ) : null}
      <div className="-ms-1.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 text-muted-foreground text-xs">
        {pr && context.threadRef ? (
          <ChatPullRequestChip hostRef={context.threadRef} pr={pr} />
        ) : null}
        {row.archived ? (
          <UnarchiveTaskButton action={context.unarchive} threadRef={ref} title={row.title} />
        ) : (
          <OpenChat context={context} row={row} shell={shell} className={linkClass}>
            {gt`Open chat`}
          </OpenChat>
        )}
        {context.threadRef && shell && !row.archived ? (
          <ManagedChatControls
            actions={context.actions}
            threadRef={context.threadRef}
            leadRef={context.leadRef}
            chat={shell}
            needsYou={row.state === "needs-you"}
          />
        ) : null}
        {row.queuedLaunch && context.actions.canSetAgent ? (
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`Remove ${{ title: row.title }} from the queue`}
            onClick={() =>
              void setOrchestratorAgents([{ ref, orchestratorThreadId: null, queuedOnly: true }])
            }
          >
            {gt`Remove from queue`}
          </Button>
        ) : null}
      </div>
      {owner ? <p className="text-muted-foreground text-xs">{owner}</p> : null}
      {row.state === "complete" || row.state === "stopped" || row.state === "archived" ? null : (
        <WorkDependencies
          hostRef={context.threadRef}
          environmentId={environmentId}
          threadId={row.threadId}
          task={row.task}
          onNavigate={context.onNavigate}
        />
      )}
      {row.task ? <TaskEvidence task={row.task} /> : null}
    </div>
  );
}

function HelperChat({
  context,
  threadId,
}: {
  readonly context: WorkRowContext;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(context.environmentId, threadId);
  const className = cn(linkClass, "text-muted-foreground text-xs");
  if (context.threadRef)
    return (
      <PanelChatButton
        hostRef={context.threadRef}
        target={ref}
        className={className}
        label={undefined}
      >
        {gt`Open chat`}
      </PanelChatButton>
    );
  return (
    <Link
      className={className}
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      onClick={() => context.onNavigate?.()}
    >
      {gt`Open chat`}
    </Link>
  );
}

export function Prompt({
  context,
  prompt,
  tasks,
  pane = false,
}: {
  readonly context: WorkRowContext;
  readonly prompt: WorkPrompt;
  readonly tasks: WorkAnswer["tasks"];
  readonly pane?: boolean;
}) {
  const gt = useGT();
  const { request, ref } = prompt;
  const unclear = !tasks.every((task) => task.threadId === ref.threadId);
  const from =
    unclear && prompt.request.source.id !== context.leadRef?.threadId ? (
      <p dir="auto" className="wrap-anywhere text-muted-foreground text-xs">
        {gt`From ${{ title: request.source.title }}`}
      </p>
    ) : null;
  return (
    <div className={cn("grid min-w-0 gap-2", pane ? "" : "ps-8 pe-2 pb-2")}>
      {from}
      {prompt.kind === "question" ? (
        <QuestionAnswer threadRef={ref} request={prompt.question} work />
      ) : prompt.kind === "approval" ? (
        <WorkApproval prompt={prompt} />
      ) : (
        <OpenPrompt context={context} prompt={prompt} />
      )}
    </div>
  );
}

function WorkApproval({ prompt }: { readonly prompt: Extract<WorkPrompt, { kind: "approval" }> }) {
  const live = useAtomValue(environmentThreadDetails.statusAtom(prompt.ref)) === "live";
  return (
    <ApprovalCard
      entry={{ thread: prompt.ref, title: prompt.request.source.title, approval: prompt.approval }}
      heading={false}
      live={live}
    />
  );
}

function OpenPrompt({
  context,
  prompt,
}: {
  readonly context: WorkRowContext;
  readonly prompt: WorkPrompt;
}) {
  const gt = useGT();
  const { request } = prompt;
  const { chat } = prompt;
  return (
    <>
      {request.detail ? (
        <p dir="auto" className="wrap-anywhere text-muted-foreground">
          {request.detail}
        </p>
      ) : null}
      {context.threadRef ? (
        <OrchestratorRequestAction
          hostRef={context.threadRef}
          chat={chat}
          request={request}
          primary
        />
      ) : (
        <Button
          size="sm"
          variant="default"
          className="justify-self-start"
          render={
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(prompt.ref)}
              onClick={() => context.onNavigate?.()}
            />
          }
        >
          {gt`Open chat`}
        </Button>
      )}
    </>
  );
}

/** The server says it needs the user, but this client can't show the request yet. */
function MissingPrompt({
  context,
  row,
}: {
  readonly context: WorkRowContext;
  readonly row: ProjectWorkRow;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(scopeThreadRef(context.environmentId, row.threadId));
  return (
    <div className="ps-6.5 pb-2 text-xs">
      <OpenChat context={context} row={row} shell={shell} className={linkClass}>
        {gt`Open chat`}
      </OpenChat>
    </div>
  );
}

/** A request and the tasks it holds up. Beside a pane, the rows stand alone and the pane asks. */
export function AnswerBlock({
  context,
  answer,
}: {
  readonly context: WorkRowContext;
  readonly answer: WorkAnswer & { readonly nodes: ReadonlyArray<WorkNode> };
}) {
  return (
    <article className="grid min-w-0 gap-1 border-warning/24 not-first:mt-1 not-first:border-t not-first:pt-2">
      <ul className="grid min-w-0">
        {answer.nodes.map((node) => (
          <WorkRow key={node.row.threadId} context={context} node={node} tone="need" />
        ))}
      </ul>
      {context.selection ? null : (
        <>
          {answer.prompts.map((prompt) => (
            <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} />
          ))}
          {answer.prompts.length === 0 && answer.tasks[0] ? (
            <MissingPrompt context={context} row={answer.tasks[0]} />
          ) : null}
        </>
      )}
    </article>
  );
}
