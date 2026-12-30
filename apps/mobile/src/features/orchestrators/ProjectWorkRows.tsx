import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  orchestratorRequestRowCopy,
  type ProjectWorkRow,
  taskStageName,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  successful,
  taskStageMark,
  type TaskStageMark,
  type WorkAnswer,
  workAgents,
  workFact,
  workNodeState,
  type WorkFactContext,
  type WorkNode,
  type WorkPrompt,
  workProgress,
  workPullRequest,
  workSummary,
  workTaskAction,
} from "@t3tools/client-runtime/project-work";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useState } from "react";
import {
  Animated,
  Pressable,
  StyleSheet,
  useAnimatedValue,
  useWindowDimensions,
  View,
} from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useNavigateToPullRequest } from "../../native/useOpenPullRequest";
import { useEnvironmentServerConfig, useQuietThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { ThreadApproval } from "../threads/ChildThreadApprovals";
import { QuestionAnswer } from "../threads/NextActions";
import {
  normalizeServerProviders,
  SubagentProviderMark,
  useSubagentProvider,
} from "../threads/SubagentRow";
import {
  Evidence,
  useOpenRequest,
  useSettleTask,
  useTaskAction,
  useUnarchiveTask,
  WorkDependencies,
} from "./TaskRow";

/** Each group's color. The circle's fill is the task's stage. */
export type WorkTone = "need" | "working" | "waiting" | "blocked" | "finished";

export const WORK_TONE_CLASS = {
  need: "text-warning-foreground",
  working: "text-adaptive-sky-600-400",
  waiting: "text-foreground-muted",
  blocked: "text-danger-foreground",
  finished: "text-adaptive-emerald-600-400",
} as const satisfies Record<WorkTone, string>;

const FILL = { 1: 0.25, 2: 0.5, 3: 0.75 } as const;
const INNER = 2.5;
const CIRCUMFERENCE = 2 * Math.PI * INNER;

const stepped = (progress: number) => Math.floor(progress * 24) / 24;

/** One arc turning around the mark of a task an agent is working on. */
function WorkingArc({ color }: { readonly color: string | undefined }) {
  const progress = useAnimatedValue(0, { useNativeDriver: true });
  // Reanimated loops commit every frame. See docs/internals/16_performance-regressions.md.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the native rotation while the arc is mounted and stops it on cleanup
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: 2400,
        easing: stepped,
        useNativeDriver: true,
        isInteraction: false,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [progress]);
  const rotate = progress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return (
    <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ rotate }] }]}>
      <Svg width={20} height={20} viewBox="0 0 18 18" fill="none">
        <Circle
          cx={9}
          cy={9}
          r={7.25}
          stroke={color}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeDasharray="11 34.55"
        />
      </Svg>
    </Animated.View>
  );
}

/** A quarter per stage up to testing, a full disc in review, and a tick once done. */
function StageMark({
  mark,
  tone,
  working = false,
}: {
  readonly mark: TaskStageMark;
  readonly tone: WorkTone;
  readonly working?: boolean;
}) {
  const active = useAppActive();
  const focused = useIsFocused();
  const still = useReduceMotionEnabled();
  const turning = working && mark !== "done" && active && focused && !still;
  const { color } = useResolveClassNames(WORK_TONE_CLASS[tone]);
  const { backgroundColor } = useResolveClassNames("bg-grouped-card");
  return (
    <View>
      <Svg width={20} height={20} viewBox="0 0 18 18" fill="none">
        {mark === "done" ? (
          <>
            <Circle cx={9} cy={9} r={8} fill={color} />
            <Path
              d="m5.6 9.3 2.3 2.3 4.6-4.9"
              stroke={backgroundColor}
              strokeWidth={1.7}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        ) : (
          <>
            <Circle
              cx={9}
              cy={9}
              r={7.25}
              stroke={color}
              strokeWidth={1.5}
              strokeOpacity={turning ? 0.3 : 1}
              {...(mark === "none" ? { strokeDasharray: "2.6 1.955" } : {})}
            />
            {mark === "full" ? <Circle cx={9} cy={9} r={5} fill={color} /> : null}
            {typeof mark === "number" ? (
              <Circle
                cx={9}
                cy={9}
                r={INNER}
                stroke={color}
                strokeWidth={INNER * 2}
                strokeDasharray={`${CIRCUMFERENCE * FILL[mark]} ${CIRCUMFERENCE}`}
                transform="rotate(-90 9 9)"
              />
            ) : null}
          </>
        )}
      </Svg>
      {turning ? <WorkingArc color={color as string | undefined} /> : null}
    </View>
  );
}

function useAgent(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  const provider = useSubagentProvider(environmentId, {
    providerInstanceId: instanceId,
    driver: undefined,
  });
  return {
    provider,
    name: provider.provider ? resolveProviderInstanceDisplayName(provider.provider) : instanceId,
  };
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
  readonly named?: boolean;
}) {
  const { provider, name } = useAgent(environmentId, instanceId);
  return (
    <View
      accessible={!named}
      accessibilityLabel={name}
      className={cn("flex-row items-center gap-1.5", !brand && "opacity-60")}
    >
      <SubagentProviderMark provider={provider} size={15} />
      {named ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {name}
        </Text>
      ) : null}
    </View>
  );
}

export interface WorkRowContext {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly leadThreadId: ThreadId | undefined;
  readonly selectedThreadId: ThreadId | null;
  readonly onOpen: (ref: ScopedThreadRef, origin: ThreadId) => void;
  /** Beside a pane, a row shows its task there instead of opening under itself. */
  readonly select?: ((threadId: ThreadId) => void) | undefined;
  /** In a list of several projects, the project a task that needs the user belongs to. */
  readonly projectTitle?: ((row: ProjectWorkRow) => string | undefined) | undefined;
}

export function useWorkFactContext(environmentId: EnvironmentId): WorkFactContext {
  const m = useMessages();
  const providers = normalizeServerProviders(useEnvironmentServerConfig(environmentId));
  const now = useNowMinuteMs();
  return {
    m,
    now,
    agentName: (agent) => {
      const provider = providers.find((candidate) => candidate.instanceId === agent);
      return provider ? resolveProviderInstanceDisplayName(provider) : undefined;
    },
  };
}

function TextLink(props: {
  readonly label: string;
  /** What it opens or changes, where several rows show the same label. */
  readonly name?: string;
  readonly role?: "link" | "button";
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={props.role ?? "link"}
      accessibilityLabel={props.name ?? props.label}
      className="min-h-11 justify-center active:opacity-60"
      onPress={props.onPress}
    >
      <Text textRole="footnote" className="font-t3-medium text-primary-text">
        {props.label}
      </Text>
    </Pressable>
  );
}

const TONE_BY_STATE = {
  "needs-you": "need",
  blocked: "blocked",
  working: "working",
} as const satisfies Partial<Record<ProjectWorkRow["state"], WorkTone>>;

export const nodeTone = (node: WorkNode): WorkTone => {
  const state = workNodeState(node);
  return successful(node.row)
    ? "finished"
    : state in TONE_BY_STATE
      ? TONE_BY_STATE[state as keyof typeof TONE_BY_STATE]
      : "waiting";
};

function useTaskStages(environmentId: EnvironmentId, row: ProjectWorkRow) {
  const settings = useEnvironmentServerConfig(environmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
  return resolveTaskStages(resolveProjectSettings(settings, row.projectId).settings.taskStages);
}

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
  const [opened, setOpened] = useState(false);
  const { row } = node;
  const { environmentId, select } = context;
  const stages = useTaskStages(environmentId, row);
  const fact = workFact(node, useWorkFactContext(environmentId));
  const stage =
    row.stage && !stages.some(({ key, hidden }) => key === row.stage && hidden)
      ? (row.stageLabel ?? taskStageName({ key: row.stage }, m, row.delivery === "merged"))
      : gt`No stage reported`;
  const agents = workAgents(node, m).flatMap((agent) =>
    agent.agent === undefined ? [] : [{ ...agent, agent: agent.agent }],
  );
  const lively = tone === "working" || tone === "need" || tone === "blocked";
  const selected = context.selectedThreadId === row.threadId;
  const open = !select && opened;
  const project = node.follows ? undefined : context.projectTitle?.(row);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          row.title,
          project,
          fact?.text.startsWith(stage) ? null : stage,
          fact?.text,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityState={select ? { selected } : { expanded: open }}
        className={cn(
          "min-h-11 flex-row items-start gap-3 px-4 py-2.5 active:opacity-60",
          selected && (select ? "bg-subtle-strong" : "border-l-2 border-accent"),
        )}
        onPress={() => (select ? select(row.threadId) : setOpened(!opened))}
      >
        <View className="w-5 items-center pt-0.5">
          <StageMark
            mark={taskStageMark(row, stages)}
            tone={tone}
            working={row.state === "working" || node.helpers.length > 0}
          />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            textRole="body"
            className={cn("text-foreground", tone === "need" && "font-t3-bold")}
          >
            {row.title}
          </Text>
          {project || fact ? (
            <Text
              textRole="footnote"
              className={fact?.bad ? "text-danger-foreground" : "text-foreground-muted"}
            >
              {[project, fact?.text].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
        </View>
        <View className="flex-row items-center gap-1 pt-1">
          {agents.slice(0, 2).map((agent) => (
            <AgentLogo
              key={agent.key}
              environmentId={environmentId}
              instanceId={agent.agent}
              brand={lively || agent.active}
            />
          ))}
          {agents.length > 2 ? (
            <Text textRole="footnote" className="text-foreground-muted">
              +{agents.length - 2}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {open ? <WorkDetail context={context} node={node} /> : null}
      {node.kids.length ? (
        <View className="ms-[25px] border-l border-border">
          {node.kids.map((kid) => (
            <WorkRow key={kid.row.threadId} context={context} node={kid} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** The path a task takes, with the stage it has reached. Hidden until one is reported. */
function StageTrack({
  environmentId,
  row,
}: {
  readonly environmentId: EnvironmentId;
  readonly row: ProjectWorkRow;
}) {
  const gt = useGT();
  const m = useMessages();
  const { fontScale } = useWindowDimensions();
  const steps = workProgress(row, useTaskStages(environmentId, row), m);
  if (!steps.length) return null;
  return (
    <View className="gap-1.5 py-1">
      <Text
        accessibilityRole="header"
        textRole="footnote"
        className="font-t3-medium text-foreground-muted"
      >
        {gt`Progress`}
      </Text>
      <View className="flex-row flex-wrap gap-y-1.5">
        {steps.map(({ key, label, reached, current }) => (
          <View
            key={key}
            accessible
            accessibilityLabel={label}
            accessibilityState={{ selected: current }}
            className="flex-1 items-center gap-1"
            style={{ minWidth: 56 * fontScale }}
          >
            <View className="h-3 w-full items-center justify-center">
              <View
                className={cn(
                  "absolute h-px w-full",
                  reached ? "bg-foreground-muted" : "bg-border",
                )}
              />
              <View
                className={cn(
                  "size-2.5 rounded-full border",
                  current
                    ? "border-adaptive-sky-600-400 bg-adaptive-sky-600-400"
                    : reached
                      ? "border-foreground-muted bg-foreground-muted"
                      : "border-foreground-muted bg-grouped-card",
                )}
              />
            </View>
            <Text
              textRole="footnote"
              numberOfLines={2}
              className={cn(
                "text-center",
                current ? WORK_TONE_CLASS.working : "text-foreground-muted",
              )}
            >
              {label}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/**
 * Everything about one task that its row leaves out: where it stands in a sentence, its stages, the
 * agents on it and the ways into its chat. Under the row on a phone, in the pane beside a wide list.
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
  const shell = useQuietThreadShell(
    row.queuedLaunch || row.archived ? null : { environmentId, threadId: row.threadId },
  );
  const action = useTaskAction(environmentId, row, shell, context.connected);
  const unarchive = useUnarchiveTask(environmentId, context.connected);
  const settle = useSettleTask(environmentId, context.connected);
  const change = settle ? workTaskAction(node, shell) : null;
  const openPullRequest = useNavigateToPullRequest({ replace: false });
  const summary = workSummary(node, useWorkFactContext(environmentId), pane);
  const agents = workAgents(node, m);
  const earlier = (row.agents ?? []).slice(1);
  const pr = workPullRequest(row, shell);
  const owner =
    !row.userStarted && row.ownerTitle && row.ownerThreadId !== row.threadId
      ? gt`Managed by ${{ orchestrator: row.ownerTitle }}`
      : null;
  const openChat = (threadId: ThreadId) =>
    context.onOpen({ environmentId, threadId }, row.threadId);
  const onOpen = () => openChat(row.queuedLaunch ? row.ownerThreadId : row.threadId);
  return (
    <View className="pb-2">
      <View className={cn("gap-1.5", pane ? "" : "pe-4 ps-12")}>
        {summary ? (
          <Text textRole={pane ? "body" : "footnote"} className="text-foreground-muted">
            {summary}
          </Text>
        ) : null}
        <StageTrack environmentId={environmentId} row={row} />
        {agents.map((agent) =>
          agent.agent === undefined ? null : (
            <View key={agent.key} className="flex-row items-center gap-x-2">
              <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2">
                <AgentLogo
                  environmentId={environmentId}
                  instanceId={agent.agent}
                  brand={agent.active}
                  named
                />
                <Text textRole="footnote" className="shrink text-foreground-muted">
                  {agent.what}
                </Text>
              </View>
              {agent.key === row.threadId ? null : (
                <TextLink
                  label={gt`Open chat`}
                  name={gt`Open reviewer chat for ${{ title: agent.what }}`}
                  onPress={() => openChat(agent.threadId)}
                />
              )}
            </View>
          ),
        )}
        {earlier.length ? (
          <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt({ context: "agents that worked on a task before" })`Earlier`}
            </Text>
            {earlier.map((agent) => (
              <AgentLogo key={agent} environmentId={environmentId} instanceId={agent} named />
            ))}
          </View>
        ) : null}
        <View className="flex-row flex-wrap items-center gap-x-5">
          {!row.archived ? (
            <TextLink
              label={row.queuedLaunch ? gt`Open owner` : gt`Open chat`}
              name={
                row.queuedLaunch
                  ? gt`Open owner of ${{ title: row.title }}`
                  : gt`Open chat for ${{ title: row.title }}`
              }
              onPress={onOpen}
            />
          ) : unarchive ? (
            <TextLink
              role="button"
              label={gt({ context: "verb, swipe action" })`Unarchive`}
              name={gt`Unarchive ${{ title: row.title }}`}
              onPress={() => unarchive(row, onOpen)}
            />
          ) : null}
          {pr ? (
            <TextLink
              label={`#${pr.number}`}
              name={gt`Open pull request #${{ number: String(pr.number) }}`}
              onPress={() =>
                void openPullRequest(pr.target.url, { environmentId, projectId: row.projectId })
              }
            />
          ) : null}
          {settle && change ? (
            <TextLink
              role="button"
              label={change === "finish" ? gt`Finish` : change === "reopen" ? gt`Reopen` : gt`Wake`}
              name={
                change === "finish"
                  ? gt`Finish ${{ title: row.title }}`
                  : change === "reopen"
                    ? gt`Reopen ${{ title: row.title }}`
                    : gt`Wake ${{ title: row.title }}`
              }
              onPress={() => void settle(row.threadId, change)}
            />
          ) : null}
          {action ? (
            <TextLink
              role="button"
              label={action.title}
              name={`${action.title}, ${row.title}`}
              onPress={action.run}
            />
          ) : null}
        </View>
        {owner && !row.queuedLaunch ? (
          <TextLink
            label={owner}
            name={gt`Open owner of ${{ title: row.title }}`}
            onPress={() => openChat(row.ownerThreadId)}
          />
        ) : null}
      </View>
      {row.state === "complete" || row.state === "stopped" || row.state === "archived" ? null : (
        <WorkDependencies
          environmentId={environmentId}
          threadId={row.threadId}
          task={row.task}
          waitsOn={row.waitsOn}
          onOpen={(ref) => context.onOpen(ref, row.threadId)}
        />
      )}
      {row.task ? <Evidence task={row.task} /> : null}
    </View>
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
  const m = useMessages();
  const { request, ref } = prompt;
  const openRequest = useOpenRequest((target) => context.onOpen(target, ref.threadId));
  const elsewhere =
    ref.threadId !== context.leadThreadId && !tasks.every((task) => task.threadId === ref.threadId);
  return (
    <View className={cn("gap-2 pb-3", pane ? "" : "pe-4 ps-12")}>
      {elsewhere ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`From ${{ title: request.source.title }}`}
        </Text>
      ) : null}
      {prompt.kind === "question" ? (
        <QuestionAnswer threadRef={ref} request={prompt.question} work />
      ) : prompt.kind === "approval" ? (
        <WorkApproval prompt={prompt} />
      ) : (
        <>
          {request.detail ? <Text className="text-foreground-muted">{request.detail}</Text> : null}
          <Button
            size="compact"
            tone="primary"
            label={orchestratorRequestRowCopy(request, m).action}
            onPress={() => openRequest(request)}
          />
        </>
      )}
    </View>
  );
}

function WorkApproval({ prompt }: { readonly prompt: Extract<WorkPrompt, { kind: "approval" }> }) {
  const live = useAtomValue(environmentThreadDetails.statusAtom(prompt.ref)) === "live";
  return (
    <ThreadApproval
      entry={{ thread: prompt.ref, title: prompt.request.source.title, approval: prompt.approval }}
      heading={false}
      live={live}
    />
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
  const gt = useGT();
  const task = answer.tasks[0];
  return (
    <View>
      {answer.nodes.map((node) => (
        <WorkRow key={node.row.threadId} context={context} node={node} tone="need" />
      ))}
      {context.select
        ? null
        : answer.prompts.map((prompt) => (
            <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} />
          ))}
      {!context.select && answer.prompts.length === 0 && task ? (
        <View className="pe-4 ps-12">
          <TextLink
            label={gt`Open chat`}
            name={gt`Open request in ${{ title: task.title }}`}
            onPress={() =>
              context.onOpen(
                { environmentId: context.environmentId, threadId: task.threadId },
                task.threadId,
              )
            }
          />
        </View>
      ) : null}
    </View>
  );
}

/** A group that folds. Closed, it still says what its tasks wait on. */
export function FoldGroup({
  label,
  count,
  digest,
  finished = false,
  open,
  onOpenChange,
  children,
}: {
  readonly label: string;
  readonly count: string;
  readonly digest?: string;
  readonly finished?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}) {
  return (
    <View className="overflow-hidden rounded-2xl bg-grouped-card">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[`${label} ${count}`, open ? null : digest].filter(Boolean).join(", ")}
        accessibilityState={{ expanded: open }}
        className="min-h-12 flex-row items-center gap-3 px-4 active:opacity-60"
        onPress={() => onOpenChange(!open)}
      >
        <View className="w-5 items-center">
          <SymbolView
            name={finished ? "checkmark.circle.fill" : "pause"}
            size={20}
            tintColorClassName={
              finished ? "accent-adaptive-emerald-600-400" : "accent-foreground-muted"
            }
          />
        </View>
        <Text className="shrink-0 font-t3-medium text-foreground-muted">{label}</Text>
        <Text className="text-foreground-muted">{count}</Text>
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 text-foreground-muted"
        >
          {open ? null : digest}
        </Text>
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={14}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {open ? <View className="pb-2">{children}</View> : null}
    </View>
  );
}
