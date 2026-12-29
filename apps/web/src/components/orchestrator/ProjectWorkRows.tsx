import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  assignmentChat,
  projectTaskDetails,
  projectTaskReasonLabel,
  projectWorkStateLabel,
  type ProjectWorkRow,
  taskStageName,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  taskStageMark,
  type TaskStageMark,
  type WorkAnswer,
  type WorkPrompt,
} from "@t3tools/client-runtime/project-work";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { type ReactNode, useId, useState } from "react";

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
}: {
  readonly mark: TaskStageMark;
  readonly tone: WorkTone;
  readonly label: string | undefined;
}) {
  const circumference = 2 * Math.PI * INNER;
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      className={cn("mt-px size-4.5 shrink-0", TONE_CLASS[tone])}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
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

export function WorkRow({
  context,
  row,
  tone,
  agentLine = false,
}: {
  readonly context: WorkRowContext;
  readonly row: ProjectWorkRow;
  readonly tone: WorkTone;
  /** Under the title: who works on it and how far, or what stopped it. Opens the chat. */
  readonly agentLine?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const [open, setOpen] = useState(false);
  const { environmentId } = context;
  const ref = scopeThreadRef(environmentId, row.threadId);
  const shell = useQuietThreadShell(row.queuedLaunch || row.archived ? null : ref);
  const stages = useTaskStages(environmentId, row);
  const stage = row.stage
    ? (row.stageLabel ?? taskStageName({ key: row.stage }, m, row.delivery === "merged"))
    : undefined;
  const current =
    shell?.runtime?.providerInstanceId ?? shell?.modelSelection.instanceId ?? row.agents?.[0];
  const earlier = (row.agents ?? []).filter((agent) => agent !== current);
  const finished = tone === "finished";
  const state = projectWorkStateLabel(row, m);
  const progress =
    tone === "blocked" && row.reason
      ? projectTaskReasonLabel(row.reason, m, row.checksUnreported)
      : (stage ?? state);
  const label = stage ?? gt`No stage reported`;
  const owner =
    !row.userStarted && row.ownerTitle && row.ownerThreadId !== row.threadId
      ? gt`Managed by ${{ orchestrator: row.ownerTitle }}`
      : null;
  const details = projectTaskDetails(row, m).filter((part) => part !== stage);
  const pr =
    context.threadRef && shell ? chatPullRequestPill(assignmentChat(shell, row.task)) : null;
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-start rounded-md hover:bg-accent/50">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 text-start text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3"
          onClick={() => setOpen(!open)}
        >
          <StageMark mark={taskStageMark(row, stages)} tone={tone} label={label} />
          <span
            dir="auto"
            className={cn("min-w-0 flex-1 wrap-anywhere", tone === "need" && "font-semibold")}
          >
            {row.title}
            {finished && row.state !== "complete" ? (
              <span className="ms-2 font-normal text-muted-foreground text-xs">{state}</span>
            ) : null}
          </span>
        </button>
        {!agentLine && current ? (
          <span className="mt-2 me-2 text-muted-foreground pointer-coarse:mt-3.5">
            <AgentLogo environmentId={environmentId} instanceId={current} />
          </span>
        ) : null}
      </div>
      {agentLine ? (
        <OpenChat
          context={context}
          row={row}
          shell={shell}
          label={gt`${{ stage: progress }}. Open ${{ title: row.title }}`}
          className="ms-8 -mt-1 mb-1 inline-flex items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-muted-foreground text-xs hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-2.5"
        >
          {current ? <AgentLogo environmentId={environmentId} instanceId={current} brand /> : null}
          {progress}
        </OpenChat>
      ) : null}
      {open ? (
        <div id={id} className="grid min-w-0 gap-1.5 ps-8 pe-2 pb-2 text-muted-foreground text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1">
            <span className="px-1.5">{[stage, ...details, owner].filter(Boolean).join(" · ")}</span>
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
                  void setOrchestratorAgents([
                    { ref, orchestratorThreadId: null, queuedOnly: true },
                  ])
                }
              >
                {gt`Remove from queue`}
              </Button>
            ) : null}
          </div>
          {earlier.length ? (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5">
              <span>{gt({ context: "agents that worked on a task before" })`Earlier`}</span>
              {earlier.map((agent) => (
                <AgentLogo key={agent} environmentId={environmentId} instanceId={agent} named />
              ))}
            </p>
          ) : null}
          {row.task && !finished ? (
            <p className="wrap-anywhere px-1.5 text-foreground">
              <span className="me-2 text-muted-foreground">
                {gt({ context: "label before a task's next step" })`Next`}
              </span>
              <bdi>{row.task.nextAction}</bdi>
            </p>
          ) : null}
          {!finished ? (
            <WorkDependencies
              hostRef={context.threadRef}
              environmentId={environmentId}
              threadId={row.threadId}
              task={row.task}
              onNavigate={context.onNavigate}
            />
          ) : null}
          {row.task ? <TaskEvidence task={row.task} /> : null}
        </div>
      ) : null}
    </li>
  );
}

function Prompt({
  context,
  prompt,
  tasks,
}: {
  readonly context: WorkRowContext;
  readonly prompt: WorkPrompt;
  readonly tasks: WorkAnswer["tasks"];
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
    <div className="grid min-w-0 gap-2 ps-8 pe-2 pb-2">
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

export function AnswerBlock({
  context,
  answer,
}: {
  readonly context: WorkRowContext;
  readonly answer: WorkAnswer;
}) {
  return (
    <article className="grid min-w-0 gap-1 border-warning/24 not-first:mt-1 not-first:border-t not-first:pt-2">
      <ul className="grid min-w-0">
        {answer.tasks.map((row) => (
          <WorkRow key={row.threadId} context={context} row={row} tone="need" />
        ))}
      </ul>
      {answer.prompts.map((prompt) => (
        <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} />
      ))}
      {answer.prompts.length === 0 && answer.tasks[0] ? (
        <MissingPrompt context={context} row={answer.tasks[0]} />
      ) : null}
    </article>
  );
}
