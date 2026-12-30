import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ProjectWorkRow,
  taskStageName,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  taskStageMark,
  type TaskStageMark,
  type WorkAnswer,
  workAgents,
  workTaskAction,
  workProgress,
  workPullRequest,
  successful,
  workFact,
  workNodeState,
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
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
import { useOrchestratorArrangement } from "../../state/orchestrators";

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
  const gt = useGT();
  const name = agent?.displayName ?? gt`Agent`;
  const color = brand && agent ? providerTextColor(agent.driverKind) : null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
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
      {named ? (
        <span className="min-w-0 truncate">{name}</span>
      ) : (
        <span className="sr-only">{name}</span>
      )}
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
} as const satisfies Partial<Record<ProjectWorkRow["state"], WorkTone>>;

const nodeTone = (node: WorkNode): WorkTone => {
  const state = workNodeState(node);
  return successful(node.row)
    ? "finished"
    : state in TONE_BY_STATE
      ? TONE_BY_STATE[state as keyof typeof TONE_BY_STATE]
      : "waiting";
};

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
  const tone = given ?? nodeTone(node);
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const [opened, setOpened] = useState(false);
  const { row } = node;
  const { environmentId, selection } = context;
  const stages = useTaskStages(environmentId, row);
  const fact = workFact(node, useWorkFactContext(environmentId));
  const stage =
    row.stage && !stages.some((step) => step.key === row.stage && step.hidden)
      ? (row.stageLabel ?? taskStageName({ key: row.stage }, m, row.delivery === "merged"))
      : undefined;
  const selected = selection?.selected === row.threadId;
  const open = !selection && opened;
  const lively = tone === "working" || tone === "need" || tone === "blocked";
  const agents = workAgents(node, m).filter((agent) => agent.agent !== undefined);
  return (
    <li
      className={cn(
        "relative min-w-0",
        node.follows &&
          "before:absolute before:-start-3 before:top-0 before:h-4 before:w-2.5 before:rounded-es-md before:border-b before:border-s before:border-border",
      )}
    >
      <button
        type="button"
        data-work-row={row.threadId}
        {...(selection
          ? { "aria-current": selected ? ("true" as const) : undefined }
          : { "aria-expanded": open, "aria-controls": open ? id : undefined })}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-start text-sm hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3",
          selected && "bg-accent hover:bg-accent",
        )}
        onClick={() => (selection ? selection.select(row.threadId) : setOpened(!opened))}
      >
        <StageMark
          mark={taskStageMark(row, stages)}
          tone={tone}
          label={stage ?? gt`No stage reported`}
          turning={row.state === "working" || node.helpers.length > 0}
        />
        <span
          className={cn(
            "flex min-w-0 flex-1 gap-x-3 gap-y-0.5",
            // A narrow list gives the title the whole line. A chained row's word stays beside it.
            node.follows === "next" || node.follows === "then"
              ? "items-baseline"
              : "flex-col @min-[21rem]:flex-row @min-[21rem]:items-baseline",
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <SharedTooltipTrigger
              label={row.title}
              render={
                <span
                  dir="auto"
                  className={cn("min-w-0 flex-1 truncate", tone === "need" && "font-semibold")}
                />
              }
            >
              {row.title}
            </SharedTooltipTrigger>
            {node.follows ? null : context.projectTag?.(row)}
          </span>
          {fact || agents.length ? (
            <span className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5 text-muted-foreground text-xs @min-[21rem]:max-w-[50%]">
              {fact ? (
                <span
                  dir="auto"
                  className={cn(
                    "min-w-0 tabular-nums",
                    open ? "wrap-break-word" : "truncate",
                    fact.bad && "text-destructive-foreground",
                  )}
                >
                  {fact.text}
                </span>
              ) : null}
              {agents.length ? (
                <span className="order-first flex shrink-0 items-center gap-1 @min-[21rem]:order-last">
                  {agents.slice(0, 2).map((agent) => (
                    <AgentLogo
                      key={agent.key}
                      environmentId={environmentId}
                      instanceId={agent.agent!}
                      brand={lively || agent.active}
                    />
                  ))}
                  {agents.length > 2 ? <span>+{agents.length - 2}</span> : null}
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
        <ul className="ms-[1.0625rem] grid min-w-0 border-border border-s ps-3">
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
  const stages = workProgress(row, useTaskStages(environmentId, row), m);
  if (!stages.length) return null;
  return (
    <section className="grid min-w-0 gap-2">
      <h4 className="font-medium text-muted-foreground text-xs">{gt`Progress`}</h4>
      <ol aria-label={gt`Progress`} className="flex min-w-0 flex-wrap gap-y-1.5">
        {stages.map(({ key, current, reached, label }) => (
          <li
            key={key}
            aria-current={current ? "step" : undefined}
            className={cn(
              "relative grid min-w-12 flex-1 justify-items-center gap-1 text-xs",
              current ? "font-medium text-info-foreground" : "text-muted-foreground",
            )}
          >
            <span className="relative flex w-full justify-center" aria-hidden>
              <span
                className={cn(
                  "absolute inset-x-0 top-1/2 border-t",
                  reached ? "border-muted-foreground" : "border-border",
                )}
              />
              <span
                className={cn(
                  "relative size-2.5 rounded-full border border-current bg-background",
                  reached && "bg-current",
                  current && "bg-info-foreground ring-3 ring-info-foreground/20",
                )}
              />
            </span>
            <SharedTooltipTrigger
              label={label}
              render={<span className="max-w-full truncate px-0.5" />}
            >
              {label}
            </SharedTooltipTrigger>
          </li>
        ))}
      </ol>
    </section>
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
  const summary = workSummary(node, facts, pane);
  const agents = workAgents(node, m);
  const earlier = (row.agents ?? []).slice(1);
  const pr = workPullRequest(row, shell);
  const taskAction = workTaskAction(node, shell);
  const lead = useOrchestratorArrangement().orchestrators.find(
    (entry) => entry.environmentId === environmentId && entry.projectId === row.projectId,
  );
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
                    <HelperChat
                      context={context}
                      threadId={agent.threadId}
                      label={gt`Open reviewer chat for ${{ title: agent.what }}`}
                    />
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
        {pr ? (
          context.threadRef ? (
            <ChatPullRequestChip hostRef={context.threadRef} pr={pr} />
          ) : (
            <a
              className={linkClass}
              href={pr.target.url}
              target="_blank"
              rel="noreferrer"
              aria-label={gt`Open pull request #${{ number: String(pr.number) }}`}
            >
              #{pr.number}
            </a>
          )
        ) : null}
        {row.archived ? (
          <UnarchiveTaskButton action={context.unarchive} threadRef={ref} title={row.title} />
        ) : (
          <OpenChat
            context={context}
            row={row}
            shell={shell}
            className={linkClass}
            label={
              row.queuedLaunch
                ? gt`Open owner of ${{ title: row.title }}`
                : gt`Open chat for ${{ title: row.title }}`
            }
          >
            {row.queuedLaunch ? gt`Open owner` : gt`Open chat`}
          </OpenChat>
        )}
        {shell && !row.archived ? (
          <ManagedChatControls
            actions={context.actions}
            threadRef={context.threadRef}
            leadRef={lead}
            chat={shell}
            canFinish={taskAction === "finish"}
          />
        ) : null}
        {(taskAction === "reopen" || taskAction === "wake") && context.actions.canSettle ? (
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={
              taskAction === "wake"
                ? gt`Wake ${{ title: row.title }}`
                : gt`Reopen ${{ title: row.title }}`
            }
            onClick={() => void context.actions.handleSettle(ref, taskAction)}
          >
            {taskAction === "wake" ? gt`Wake` : gt`Reopen`}
          </Button>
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
      {owner && !row.queuedLaunch ? (
        <HelperChat
          context={context}
          threadId={row.ownerThreadId}
          label={gt`Open owner of ${{ title: row.title }}`}
          text={owner}
        />
      ) : null}
      {row.state === "complete" || row.state === "stopped" || row.state === "archived" ? null : (
        <WorkDependencies
          hostRef={context.threadRef}
          environmentId={environmentId}
          threadId={row.threadId}
          task={row.task}
          waitsOn={row.waitsOn}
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
  label,
  text,
}: {
  readonly context: WorkRowContext;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly text?: string;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(context.environmentId, threadId);
  const className = cn(linkClass, "text-muted-foreground text-xs");
  if (context.threadRef)
    return (
      <PanelChatButton hostRef={context.threadRef} target={ref} className={className} label={label}>
        {text ?? gt`Open chat`}
      </PanelChatButton>
    );
  return (
    <Link
      className={className}
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      aria-label={label}
      onClick={(event) => {
        if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey)
          context.onNavigate?.();
      }}
    >
      {text ?? gt`Open chat`}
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
      <OpenChat
        context={context}
        row={row}
        shell={shell}
        className={linkClass}
        label={gt`Open request in ${{ title: row.title }}`}
      >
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
