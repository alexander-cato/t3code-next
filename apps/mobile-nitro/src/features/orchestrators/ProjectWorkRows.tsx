import { useAtomValue } from "@effect/atom-react";
import {
  orchestratorRequestRowCopy,
  assignmentChat,
  ownThreadPullRequests,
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
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { type ColorValue, Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { openThreadPullRequest } from "../thread/git/threadGit.ts";
import { QuestionAnswer } from "../thread/NextActions.tsx";
import { PendingApprovalCard } from "../thread/RequestCards.tsx";
import { SubagentProviderMark, useSubagentProvider } from "../thread/SubagentMeta.tsx";
import {
  CancelLaunch,
  Delivery,
  description,
  useOpenWorkThread,
  useUnarchiveTask,
  WorkDependencies,
} from "./WorkDetails.tsx";

/** Each group's color. The circle's fill is the task's stage. */
export type WorkTone = "need" | "working" | "waiting" | "blocked" | "finished";

const toneColor = (theme: Theme, tone: WorkTone) =>
  ({
    need: theme.warningForeground,
    working: theme.working,
    waiting: theme.muted,
    blocked: theme.danger,
    finished: theme.done,
  })[tone];

const STAGE_ICON = {
  none: "circle.dashed",
  start: "task.stage.start",
  1: "task.stage.1",
  2: "task.stage.2",
  3: "task.stage.3",
  full: "task.stage.full",
  done: "checkmark.circle.fill",
} as const satisfies Record<TaskStageMark, string>;

const INDENT = 48;

export interface WorkRowContext {
  readonly environmentId: EnvironmentId;
  readonly project: string;
  readonly leadThreadId: ThreadId | undefined;
}

export function WorkCard(props: {
  readonly children: ReactNode;
  readonly background?: ColorValue;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ overflow: "hidden", paddingBottom: 6 }}
      style={{ background: props.background ?? theme.groupedCard, cornerRadius: 20 }}
    >
      {props.children}
    </View>
  );
}

export function GroupTitle({
  label,
  count,
  tone,
  inner = false,
}: {
  readonly label: string;
  readonly count: string;
  readonly tone: WorkTone;
  /** A reason's heading inside a group, lined up with the titles below it. */
  readonly inner?: boolean;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 8,
        paddingTop: inner ? 8 : 12,
        paddingLeft: inner ? INDENT : 16,
        paddingRight: 16,
      }}
    >
      <Text
        fontSize={size(inner ? "footnote" : "body")}
        fontWeight={inner ? "medium" : "bold"}
        color={toneColor(theme, tone)}
        numberOfLines={0}
        layout={{ flexShrink: 1 }}
      >
        {label}
      </Text>
      <Text fontSize={size(inner ? "footnote" : "body")} color={theme.muted}>
        {count}
      </Text>
    </View>
  );
}

function Agent({
  environmentId,
  instanceId,
  named = false,
  opacity = 1,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly named?: boolean;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  const provider = useSubagentProvider(environmentId, {
    providerInstanceId: instanceId,
    driver: undefined,
  });
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }} style={{ opacity }}>
      <SubagentProviderMark provider={provider} size={15} />
      {named ? (
        <Text fontSize={size("footnote")} color={theme.muted}>
          {provider.provider ? resolveProviderInstanceDisplayName(provider.provider) : instanceId}
        </Text>
      ) : null}
    </View>
  );
}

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
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const openThread = useOpenWorkThread();
  const [open, setOpen] = useState(false);
  const { environmentId } = context;
  const shell = useAtomValue(
    environmentThreadShells.quietThreadShellAtom({ environmentId, threadId: row.threadId }),
  );
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const stages = resolveTaskStages(
    resolveProjectSettings(settings ?? DEFAULT_SERVER_SETTINGS, row.projectId).settings.taskStages,
  );
  const stage = row.stage
    ? (row.stageLabel ?? taskStageName({ key: row.stage }, m, row.delivery === "merged"))
    : undefined;
  const state = projectWorkStateLabel(row, m);
  const progress =
    tone === "blocked" && row.reason
      ? projectTaskReasonLabel(row.reason, m, row.checksUnreported)
      : (stage ?? state);
  const current =
    shell?.runtime?.providerInstanceId ?? shell?.modelSelection.instanceId ?? row.agents?.[0];
  const openChat = () =>
    openThread({
      environmentId,
      threadId: row.queuedLaunch ? row.ownerThreadId : row.threadId,
      title: row.queuedLaunch ? (row.ownerTitle ?? m(msg("Orchestrator"))) : row.title,
      subtitle: context.project,
    });
  return (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 12,
          minHeight: 44,
          paddingHorizontal: 16,
          paddingVertical: 10,
        }}
      >
        <View layout={{ paddingTop: 1 }}>
          <Icon
            name={STAGE_ICON[taskStageMark(row, stages)]}
            size={20}
            color={toneColor(theme, tone)}
          />
        </View>
        <Text
          fontSize={size("body")}
          color={theme.foreground}
          numberOfLines={0}
          {...(tone === "need" ? { fontWeight: "bold" as const } : {})}
          layout={{ flex: 1 }}
        >
          {row.title}
        </Text>
        {!agentLine && current ? (
          <View layout={{ paddingTop: 3 }}>
            <Agent environmentId={environmentId} instanceId={current} opacity={0.6} />
          </View>
        ) : null}
        <MenuOverlay
          accessibilityTitle={[row.title, stage ?? m(msg("No stage reported"))].join(", ")}
          items={[]}
          onSelect={() => {}}
          onPress={() => setOpen(!open)}
        />
      </View>
      {agentLine ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            minHeight: 36,
            marginTop: -8,
            paddingLeft: INDENT,
            paddingRight: 16,
          }}
        >
          {current ? <Agent environmentId={environmentId} instanceId={current} /> : null}
          <Text
            fontSize={size("footnote")}
            color={theme.muted}
            numberOfLines={0}
            layout={{ flexShrink: 1 }}
          >
            {progress}
          </Text>
          <MenuOverlay
            accessibilityTitle={m(msg`${{ stage: progress }}. Open ${{ title: row.title }}`)}
            items={[]}
            onSelect={() => {}}
            onPress={openChat}
          />
        </View>
      ) : null}
      {open ? (
        <RowDetails
          context={context}
          row={row}
          stage={stage}
          current={current}
          finished={tone === "finished"}
          onOpen={openChat}
        />
      ) : null}
    </View>
  );
}

function RowDetails({
  context: { environmentId },
  row,
  stage,
  current,
  finished,
  onOpen,
}: {
  readonly context: WorkRowContext;
  readonly row: ProjectWorkRow;
  readonly stage: string | undefined;
  readonly current: ProviderInstanceId | undefined;
  readonly finished: boolean;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const unarchive = useUnarchiveTask(environmentId);
  const shell = useAtomValue(
    environmentThreadShells.quietThreadShellAtom({ environmentId, threadId: row.threadId }),
  );
  const pr = shell
    ? resolveThreadCurrentPullRequestLink(ownThreadPullRequests(assignmentChat(shell, row.task)))
    : null;
  const earlier = (row.agents ?? []).filter((agent) => agent !== current);
  const details = description(
    stage,
    finished && row.state !== "complete" ? projectWorkStateLabel(row, m) : null,
    ...projectTaskDetails(row, m).filter((part) => part !== stage),
    !row.userStarted && row.ownerTitle && row.ownerThreadId !== row.threadId
      ? m(msg`Managed by ${{ orchestrator: row.ownerTitle }}`)
      : null,
  );
  return (
    <View layout={{ paddingBottom: 8 }}>
      <View layout={{ gap: 4, paddingLeft: INDENT, paddingRight: 16 }}>
        {details ? (
          <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={0}>
            {details}
          </Text>
        ) : null}
        {earlier.length ? (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
            <Text fontSize={size("footnote")} color={theme.muted}>
              {m(msg({ context: "agents that worked on a task before" })`Earlier`)}
            </Text>
            {earlier.map((agent) => (
              <Agent key={agent} environmentId={environmentId} instanceId={agent} named />
            ))}
          </View>
        ) : null}
      </View>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", paddingLeft: INDENT - 20 }}>
        {!row.archived ? (
          <Button compact tone="text" label={m(msg("Open chat"))} onPress={onOpen} />
        ) : unarchive ? (
          <Button
            compact
            tone="text"
            label={m(msg({ context: "verb, swipe action" })`Unarchive`)}
            onPress={() => void unarchive(row, onOpen)}
          />
        ) : null}
        {pr ? (
          <Button
            compact
            tone="text"
            label={`#${pr.number}`}
            onPress={() =>
              openThreadPullRequest(navigation, { environmentId, projectId: row.projectId }, pr.url)
            }
          />
        ) : null}
      </View>
      {row.task ? <Delivery task={row.task} label={null} next={!finished} /> : null}
      {!finished ? (
        <WorkDependencies environmentId={environmentId} threadId={row.threadId} task={row.task} />
      ) : null}
      {row.queuedLaunch ? (
        <CancelLaunch environmentId={environmentId} threadId={row.threadId} title={row.title} />
      ) : null}
    </View>
  );
}

function Prompt({
  context,
  prompt,
  answer,
}: {
  readonly context: WorkRowContext;
  readonly prompt: WorkPrompt;
  readonly answer: WorkAnswer;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const openThread = useOpenWorkThread();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { request, ref } = prompt;
  const { source, status } = request;
  const canOperate = useEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);
  const elsewhere =
    ref.threadId !== context.leadThreadId &&
    !answer.tasks.every((task) => task.threadId === ref.threadId);
  return (
    <View layout={{ gap: 8, paddingLeft: INDENT, paddingRight: 16, paddingBottom: 12 }}>
      {elsewhere ? (
        <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={0}>
          {m(msg`From ${{ title: source.title }}`)}
        </Text>
      ) : null}
      {prompt.kind === "question" ? (
        <QuestionAnswer threadRef={ref} request={prompt.question} work />
      ) : prompt.kind === "approval" ? (
        <WorkApproval prompt={prompt} canOperate={canOperate} />
      ) : (
        <>
          {request.detail ? (
            <Text color={theme.muted} numberOfLines={0}>
              {request.detail}
            </Text>
          ) : null}
          <Button
            compact
            tone="primary"
            label={orchestratorRequestRowCopy(request, m).action}
            onPress={() => {
              if (status.phase === "ci-approval")
                openThreadPullRequest(navigation, source, status.pr.url);
              else openThread({ ...ref, title: source.title, subtitle: context.project });
            }}
          />
        </>
      )}
    </View>
  );
}

function WorkApproval({
  prompt,
  canOperate,
}: {
  readonly prompt: Extract<WorkPrompt, { kind: "approval" }>;
  readonly canOperate: boolean;
}) {
  const live = useAtomValue(environmentThreadDetails.statusAtom(prompt.ref)) === "live";
  return (
    <PendingApprovalCard
      threadRef={prompt.ref}
      approval={prompt.approval}
      canOperate={canOperate}
      live={live}
    />
  );
}

export function AnswerBlock({
  context,
  answer,
}: {
  readonly context: WorkRowContext;
  readonly answer: WorkAnswer;
}) {
  const m = useMessages();
  const openThread = useOpenWorkThread();
  const task = answer.tasks[0];
  return (
    <View>
      {answer.tasks.map((row) => (
        <WorkRow key={row.threadId} context={context} row={row} tone="need" />
      ))}
      {answer.prompts.map((prompt) => (
        <Prompt key={prompt.key} context={context} prompt={prompt} answer={answer} />
      ))}
      {answer.prompts.length === 0 && task ? (
        <View layout={{ paddingLeft: INDENT - 20 }}>
          <Button
            compact
            tone="text"
            label={m(msg("Open chat"))}
            onPress={() =>
              openThread({
                environmentId: context.environmentId,
                threadId: task.threadId,
                title: task.title,
                subtitle: context.project,
              })
            }
          />
        </View>
      ) : null}
    </View>
  );
}

/** Collapsed until opened. A search or a state filter shows its rows, then it collapses again. */
export function FoldGroup({
  label,
  count,
  finished = false,
  expanded,
  onExpandedChange,
  reveal,
  children,
}: {
  readonly label: string;
  readonly count: string;
  readonly finished?: boolean;
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly reveal: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  const [hidden, setHidden] = useState(false);
  const open = reveal ? !hidden : expanded;
  return (
    <WorkCard>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 48,
          paddingTop: 6,
          paddingHorizontal: 16,
        }}
      >
        <Icon
          name={finished ? "checkmark.circle.fill" : "pause"}
          size={20}
          color={toneColor(theme, finished ? "finished" : "waiting")}
        />
        <Text
          fontSize={size("body")}
          fontWeight="medium"
          color={theme.muted}
          layout={{ flexShrink: 1 }}
        >
          {label}
        </Text>
        <Text fontSize={size("body")} color={theme.muted} layout={{ flex: 1 }}>
          {count}
        </Text>
        <Icon name={open ? "chevron.down" : "chevron.right"} size={14} color={theme.chevron} />
        <MenuOverlay
          accessibilityTitle={`${label} ${count}`}
          items={[]}
          onSelect={() => {}}
          onPress={() => (reveal ? setHidden(open) : onExpandedChange(!open))}
        />
      </View>
      {open ? children : null}
    </WorkCard>
  );
}
