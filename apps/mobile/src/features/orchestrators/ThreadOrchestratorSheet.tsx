import { ThreadAgentsSheet } from "../threads/ThreadAgentsSheet";
import { GlobalWork } from "./GlobalWork";
import { ProjectWork } from "./ProjectTasksSheet";
import { useCanReadProjectTasks } from "../../state/orchestrators";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  chatTaskStage,
  launchState,
  projectTaskStateLabel,
  matchesOrchestratorWork,
  ORCHESTRATOR_WORK_LABELS,
  ORCHESTRATOR_WORK_SECTIONS,
  orchestratorChatStatus,
  orchestratorChatStatusDetail,
  orchestratorDeliveryLabel,
  orchestratorNeedsYouRequestCount,
  orchestratorWorkLabel,
  type OrchestratorWorkItem,
  taskStageCompactLabel,
  uniqueOrchestratorHistory,
  type EnvironmentOrchestrator,
  type OrchestratorSubscription,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  isGlobalOrchestratorThreadId,
  type OrchestratorHistoryItem,
  type ProjectTaskState,
  ORCHESTRATOR_MAX_AGENT_LIMIT,
} from "@t3tools/contracts/orchestrators";
import { type ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TaskStagePosition } from "@t3tools/shared/taskStages";
import * as Haptics from "expo-haptics";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SearchField } from "../../components/ui/SearchField";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useHardwareBack } from "../../lib/backHandler";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { useNavigateToPullRequest, useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useProject, useProjects } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorArrangement,
  useCanSetOrchestratorAgent,
  useOrchestrator,
  useOrchestratorWork,
} from "../../state/orchestrators";
import { useDebouncedValue } from "../../state/queries";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { describeSchedule } from "../settings/SettingsScheduledTasksRouteScreen";
import { useTaskStagesOf } from "./taskStages";
import {
  WorkDependencies,
  ActionRow,
  RequestChatRows,
  ChatReason,
  TaskRow,
  Evidence,
  chatDescription,
  taskIcons,
} from "./TaskRow";
import { useFocusedFieldAnchor } from "./useFocusedFieldAnchor";
import { canBeAgent, useSetOrchestratorAgent } from "./useOrchestratorActions";
import { unsentLabel } from "./OrchestratorFileSheet";
import { useOrchestratorSubscriptions } from "./useOrchestratorSubscriptions";

type Tab = "chats" | "history" | "listening" | "context";

/** Work, subscriptions, and context for a project or the whole environment. */
export function ThreadOrchestratorSheet({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tab?: Tab;
  readonly section?: OrchestratorWorkItem["section"];
  readonly filter?: ProjectTaskState;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const fieldAnchor = useFocusedFieldAnchor();
  const read = useEnvironmentScope(route.params.environmentId, AuthOrchestrationReadScope);
  const current = useOrchestrator(route.params);
  const orchestrator = read ? current : null;
  const supported = useCanReadProjectTasks(route.params.environmentId);
  const global = isGlobalOrchestratorThreadId(route.params.threadId);
  const [tab, setTab] = useState<Tab>(
    supported && route.params.section === "history" ? "history" : (route.params.tab ?? "chats"),
  );
  const [opened] = useState(tab);
  useHardwareBack(tab !== "chats" && tab !== opened, () => {
    setTab("chats");
    return true;
  });
  const [showActivity, setShowActivity] = useAtom(
    environmentThreadDetails.showOrchestratorActivityAtom(route.params),
  );
  const limit = useAgentLimit(orchestrator);
  const project = useProject(
    orchestrator && {
      environmentId: orchestrator.environmentId,
      projectId: orchestrator.projectId,
    },
  );
  const menu: AppBarMenu = {
    title: gt`Work options`,
    icon: "ellipsis",
    items: [
      ...(supported
        ? [
            {
              id: "history",
              title: gt`Finished work and history`,
              icon: "clock.arrow.circlepath",
              onPress: () => setTab("history"),
            },
          ]
        : []),
      {
        id: "listening",
        title: gt({ context: "what wakes an orchestrator" })`Listening`,
        icon: "bell",
        onPress: () => setTab("listening"),
      },
      {
        id: "context",
        title: gt({ context: "files an orchestrator shares with its agents" })`Shared files`,
        subtitle: gt({
          context: "folder of files an orchestrator shares with its agents",
        })`Context`,
        icon: "folder",
        onPress: () => setTab("context"),
      },
      ...(limit.value === undefined || global
        ? []
        : [
            {
              id: "limit",
              title: gt`Agents at once: ${{ count: limit.value }}`,
              items: [
                {
                  id: "more",
                  title: gt`More agents at once`,
                  icon: "plus",
                  disabled: !limit.canSet || limit.value >= ORCHESTRATOR_MAX_AGENT_LIMIT,
                  onPress: () => void limit.change(1),
                },
                {
                  id: "fewer",
                  title: gt`Fewer agents at once`,
                  icon: "minus",
                  disabled: !limit.canSet || limit.value <= 1,
                  onPress: () => void limit.change(-1),
                },
              ],
            },
          ]),
      {
        id: "activity",
        title: gt`Show background activity`,
        selected: showActivity,
        onPress: () => setShowActivity(!showActivity),
      },
    ],
  };
  const workState =
    route.params.filter ??
    (route.params.section === "inbox"
      ? "needs-you"
      : route.params.section === "ready"
        ? "ready"
        : undefined);
  const family = <ThreadAgentsSheet route={route} presentation="embedded" />;
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={global ? gt`Global orchestrator` : (project?.title ?? gt`Orchestrator`)}
        onClose={() => navigation.goBack()}
        {...(orchestrator ? { menus: [menu] } : {})}
      />
      <ScreenContent avoidsKeyboard>
        {supported && orchestrator && tab === "chats" ? (
          global ? (
            <GlobalWork
              key={workState ?? "all"}
              environmentId={orchestrator.environmentId}
              initialState={workState}
            >
              {family}
            </GlobalWork>
          ) : (
            <ProjectWork
              projectRef={orchestrator}
              key={workState ?? "all"}
              initialState={workState}
            >
              {family}
            </ProjectWork>
          )
        ) : (
          <ScrollView
            {...fieldAnchor}
            automaticallyAdjustKeyboardInsets
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-5 px-4 pt-3"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
          >
            {orchestrator === null ? (
              <Note>
                <T>This orchestrator is not available. It may be archived or offline.</T>
              </Note>
            ) : (
              <>
                {tab === "chats" ? (
                  family
                ) : (
                  <ListSection>
                    <ListActionRow
                      icon="chevron.left"
                      label={gt`Work`}
                      onPress={() => setTab("chats")}
                    />
                  </ListSection>
                )}
                {tab === "context" ? (
                  <ContextFiles orchestrator={orchestrator} />
                ) : tab === "listening" ? (
                  <Listening orchestrator={orchestrator} />
                ) : (
                  <Chats
                    orchestrator={orchestrator}
                    initialSection={tab === "history" ? "history" : route.params.section}
                    historyOnly={tab === "history"}
                  />
                )}
              </>
            )}
          </ScrollView>
        )}
      </ScreenContent>
    </View>
  );
}

/** How many agents an orchestrator runs at once. Older servers have no limit to change. */
function useAgentLimit(orchestrator: EnvironmentOrchestrator | null) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = orchestrator?.environmentId ?? null;
  const connected = useAtomValue(
    connectedEnvironmentIdsAtom,
    (ids) => environmentId !== null && ids.includes(environmentId),
  );
  const canSet = useCanSetOrchestratorAgent(environmentId) && connected;
  const setLimit = useAtomCommand(orchestratorEnvironment.setAgentLimit, { reportFailure: false });
  const value = orchestrator?.agentLimit;
  const change = async (by: number) => {
    if (!orchestrator || value === undefined) return;
    void Haptics.selectionAsync();
    const result = await setLimit({
      environmentId: orchestrator.environmentId,
      input: { orchestratorThreadId: orchestrator.threadId, agentLimit: value + by },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not change how many agents work at once`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };
  return { value, canSet, change };
}

function Note(props: { readonly children: ReactNode }) {
  return <Text className="px-2 text-sm text-foreground-muted">{props.children}</Text>;
}

const stageLabel = (position: TaskStagePosition | null, m: ReturnType<typeof useMessages>) =>
  position === null ? null : taskStageCompactLabel(position, m);

function Chats(props: {
  readonly historyOnly: boolean;
  readonly orchestrator: EnvironmentOrchestrator;
  readonly initialSection: OrchestratorWorkItem["section"] | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { orchestrator } = props;
  const { items: work, queue } = useOrchestratorWork(orchestrator);
  const [section, setSection] = useState(
    props.initialSection ??
      ORCHESTRATOR_WORK_SECTIONS.find(
        (key) =>
          work.some((item) => item.section === key) || (key === "progress" && queue.length > 0),
      ) ??
      "inbox",
  );
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputInstance>(null);
  const search = useDebouncedValue(query.trim(), 200);
  const history = section === "history";
  return (
    <>
      {props.historyOnly ? null : (
        <View className="flex-row flex-wrap gap-2">
          {ORCHESTRATOR_WORK_SECTIONS.map((key) => {
            const items = work.filter((item) => item.section === key);
            const count =
              key === "inbox"
                ? orchestratorNeedsYouRequestCount(items.map((item) => item.chat))
                : items.length + (key === "progress" ? queue.length : 0);
            const title = m(ORCHESTRATOR_WORK_LABELS[key]);
            return (
              <Chip
                key={key}
                label={key === "history" || !count ? title : `${title} · ${count}`}
                selected={section === key}
                onPress={() => setSection(key)}
              />
            );
          })}
        </View>
      )}
      {history ? (
        <View className="flex-row">
          <SearchField
            inputRef={searchRef}
            autoFocus={false}
            maxLength={256}
            accessibilityLabel={gt`Search history`}
            placeholder={gt`Search history`}
            clearAccessibilityLabel={gt`Clear search`}
            value={query}
            onChangeText={setQuery}
          />
        </View>
      ) : null}
      <WorkRows
        key={history ? `history:${search}` : section}
        orchestrator={orchestrator}
        work={work}
        queue={queue}
        section={section}
        query={history ? search : ""}
      />
    </>
  );
}

const PAGE_SIZE = 30;

function WorkRows({
  orchestrator,
  work,
  queue,
  section,
  query,
}: {
  readonly orchestrator: EnvironmentOrchestrator;
  readonly work: readonly OrchestratorWorkItem[];
  readonly queue: ReturnType<typeof useOrchestratorWork>["queue"];
  readonly section: OrchestratorWorkItem["section"];
  readonly query: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const returnToThread = useOpenThread();
  const { environmentId, projectId, threadId } = orchestrator;
  const global = isGlobalOrchestratorThreadId(threadId);
  const { ownerByThreadKey, globalByEnvironmentId } = useOrchestratorArrangement();
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const openPullRequest = useNavigateToPullRequest({ replace: true });
  const canSet = useCanSetOrchestratorAgent(environmentId) && connected;
  const setAgent = useSetOrchestratorAgent();
  const stagesOf = useTaskStagesOf(environmentId);
  const projects = useProjects();
  const titles = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  const projectTitle = (id: ProjectId) => (global || id !== projectId ? titles.get(id) : undefined);
  const history = section === "history";
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [previous, setPrevious] = useState<readonly OrchestratorHistoryItem[]>([]);
  const [offset, setOffset] = useState(0);
  const matches = work.filter(
    (item) =>
      item.section === section &&
      matchesOrchestratorWork(item, query, {
        projectTitle: isGlobalOrchestratorThreadId(item.chat.id)
          ? undefined
          : titles.get(item.projectId),
        m,
      }),
  );
  const pages = useEnvironmentQuery(
    history && connected && globalByEnvironmentId.has(environmentId)
      ? orchestratorEnvironment.history({
          environmentId,
          input: { orchestratorThreadId: threadId, query, offset },
        })
      : null,
  );
  const past = [...previous, ...(pages.data?.items ?? [])];
  const older = history ? uniqueOrchestratorHistory(work, past) : [];
  const results = history
    ? [...matches, ...older].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    : matches;
  const legacy =
    history && !globalByEnvironmentId.has(environmentId)
      ? orchestrator.agents.filter(
          (agent) =>
            agent.settled &&
            agent.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()) &&
            !work.some(({ chat }) => chat.id === agent.threadId),
        )
      : [];
  const nextOffset = pages.data?.nextOffset;
  const more = results.length > limit || nextOffset != null;
  const empty = !results.length && !legacy.length;
  return (
    <>
      {!connected ? <Note>{gt`Environment offline`}</Note> : null}
      {section === "progress" && !global ? <Queue orchestrator={orchestrator} /> : null}
      {section === "progress" && global && queue.length ? (
        <ListSection>
          {queue.map(({ entry, owner, projectId }) => (
            <View key={entry.threadId}>
              <ListRow
                label={entry.title}
                description={chatDescription(
                  projectTaskStateLabel(launchState(entry), m),
                  titles.get(projectId),
                  owner.title,
                  formatCompactRelativeTime(entry.queuedAt, m),
                )}
                onPress={() => returnToThread({ environmentId, threadId: owner.threadId })}
              />
              {entry.task?.dependsOn?.length ? (
                <WorkDependencies
                  environmentId={environmentId}
                  threadId={entry.threadId}
                  task={entry.task}
                />
              ) : null}
            </View>
          ))}
        </ListSection>
      ) : null}
      {connected &&
      empty &&
      !(section === "progress" && queue.length) &&
      !pages.isPending &&
      pages.error === null &&
      !more ? (
        <Note>
          {section === "inbox" ? (
            <T>Nothing needs you right now.</T>
          ) : history && query ? (
            <T>No matching chats</T>
          ) : (
            <T>No chats in this state now.</T>
          )}
        </Note>
      ) : null}
      {!empty || more ? (
        <ListSection>
          {results.slice(0, limit).map((item) => {
            if (!("chat" in item))
              return (
                <TaskRow
                  key={item.threadId}
                  environmentId={environmentId}
                  entry={item}
                  projectTitle={projectTitle(item.projectId)}
                  connected={connected}
                />
              );
            const { chat, task } = item;
            const ref = { environmentId, threadId: chat.id };
            const key = threadKey(ref);
            const owner = ownerByThreadKey.get(key);
            const taskStage = owner
              ? stageLabel(chatTaskStage(chat, stagesOf(chat.projectId)), m)
              : null;
            const ownChat = threadId === chat.id;
            const status = orchestratorChatStatus(chat);
            const ownerTitle = owner?.title;
            const project = isGlobalOrchestratorThreadId(chat.id)
              ? undefined
              : projectTitle(item.projectId);
            const action =
              !canSet || ownChat || global
                ? null
                : owner?.threadId === threadId
                  ? {
                      title: gt`Remove from orchestrator`,
                      destructive: true,
                      run: () => void setAgent.remove(ref),
                    }
                  : !owner && canBeAgent(chat)
                    ? {
                        title: gt`Add to orchestrator`,
                        run: () => void setAgent.add(ref, projectId),
                      }
                    : null;
            return (
              <View key={chat.id}>
                {section === "inbox" ? (
                  <RequestChatRows
                    chat={chat}
                    ownerTitle={ownerTitle}
                    projectTitle={project}
                    taskStage={orchestratorDeliveryLabel(item, m) ?? taskStage}
                    action={action}
                  />
                ) : (
                  <ActionRow
                    icon={taskIcons[item.state]}
                    label={
                      isGlobalOrchestratorThreadId(chat.id) ? gt`Global orchestrator` : chat.title
                    }
                    ownerTitle={ownerTitle}
                    description={chatDescription(
                      project,
                      orchestratorWorkLabel(item, m),
                      orchestratorDeliveryLabel(item, m) ?? taskStage,
                      "pr" in status && status.pr ? `#${status.pr.number}` : null,
                      formatCompactRelativeTime(item.updatedAt, m),
                    )}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      if ("pr" in status && status.pr && ownChat) {
                        void openPullRequest(status.pr.url, {
                          environmentId,
                          projectId: chat.projectId,
                        });
                        return;
                      }
                      returnToThread(ref);
                    }}
                    meta={
                      <ChatReason
                        detail={
                          !history
                            ? (task?.nextAction ?? orchestratorChatStatusDetail(status))
                            : undefined
                        }
                      />
                    }
                    action={action}
                  />
                )}
                {task ? <Evidence task={task} /> : null}
                {!history && task?.dependsOn?.length ? (
                  <WorkDependencies environmentId={environmentId} threadId={chat.id} task={task} />
                ) : null}
              </View>
            );
          })}
          {legacy.map((agent) => (
            <ListRow
              key={agent.threadId}
              label={agent.title}
              onPress={() => returnToThread({ environmentId, threadId: agent.threadId })}
            />
          ))}
          {more ? (
            <ListActionRow
              label={gt`Show more`}
              onPress={() => {
                setLimit(limit + PAGE_SIZE);
                if (limit >= results.length && nextOffset != null) {
                  setPrevious(older);
                  setOffset(nextOffset);
                }
              }}
            />
          ) : null}
        </ListSection>
      ) : null}
      {pages.isPending ? <AppActivityIndicator /> : null}
      {pages.error ? (
        <ListSection footer={pages.error}>
          <ListActionRow label={gt`Retry`} onPress={pages.refresh} />
        </ListSection>
      ) : null}
    </>
  );
}

/** How many agents work at once, and the launches waiting for one of them to finish. */
function Queue({ orchestrator }: { readonly orchestrator: EnvironmentOrchestrator }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, queue = [] } = orchestrator;
  const setAgent = useSetOrchestratorAgent();
  const { value: agentLimit, canSet, change } = useAgentLimit(orchestrator);
  if (agentLimit === undefined) return null;
  return (
    <ListSection title={gt({ context: "launches waiting for a free agent" })`Queue`}>
      <View className="min-h-14 flex-row items-center gap-3 px-4">
        <Text className="min-w-0 flex-1 text-base text-foreground">
          <T>Agents at once</T>
        </Text>
        {canSet ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Fewer agents at once`}
            disabled={agentLimit <= 1}
            className="size-11 items-center justify-center active:opacity-60 disabled:opacity-40"
            onPress={() => void change(-1)}
          >
            <SymbolView name="minus" size={16} tintColorClassName="accent-icon" />
          </Pressable>
        ) : null}
        <Text className="min-w-6 text-center text-base tabular-nums text-foreground">
          {agentLimit}
        </Text>
        {canSet ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`More agents at once`}
            disabled={agentLimit >= ORCHESTRATOR_MAX_AGENT_LIMIT}
            className="size-11 items-center justify-center active:opacity-60 disabled:opacity-40"
            onPress={() => void change(1)}
          >
            <SymbolView name="plus" size={16} tintColorClassName="accent-icon" />
          </Pressable>
        ) : null}
      </View>
      {queue.map((entry) => (
        <View key={entry.threadId}>
          <ActionRow
            icon="clock"
            label={entry.title}
            description={chatDescription(
              gt({ context: "a launch waiting for a free agent" })`Queued`,
              formatCompactRelativeTime(entry.queuedAt, m),
            )}
            onPress={undefined}
            action={
              canSet
                ? {
                    title: gt`Remove from queue`,
                    destructive: true,
                    run: () =>
                      void setAgent.cancelLaunch({ environmentId, threadId: entry.threadId }),
                  }
                : null
            }
          />
          {entry.task?.dependsOn?.length ? (
            <WorkDependencies
              environmentId={environmentId}
              threadId={entry.threadId}
              task={entry.task}
            />
          ) : null}
        </View>
      ))}
    </ListSection>
  );
}

function Listening({ orchestrator }: { readonly orchestrator: EnvironmentOrchestrator }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, threadId: orchestratorThreadId, agents } = orchestrator;
  const { subscriptions, tasksError, timeZone } = useOrchestratorSubscriptions(orchestrator);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openPullRequest = useOpenPullRequest({
    replace: true,
    context: { environmentId, projectId: orchestrator.projectId },
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    reportFailure: false,
  });
  const watchPullRequest = useAtomCommand(threadEnvironment.watchPullRequest, {
    reportFailure: false,
  });

  const remove = async (subscription: OrchestratorSubscription) => {
    const result =
      subscription.kind === "task"
        ? await deleteTask({ environmentId, input: { id: subscription.task.id } })
        : await watchPullRequest({
            environmentId,
            input: {
              threadId: subscription.threadId,
              host: subscription.pullRequest.host,
              repository: subscription.pullRequest.repository,
              number: subscription.pullRequest.number,
              watching: false,
            },
          });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      subscription.kind === "task" ? gt`Could not delete task` : gt`Couldn't change watching`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };
  const confirmRemove = (subscription: OrchestratorSubscription) =>
    Dialog.confirm(
      subscription.kind === "task"
        ? {
            title: gt`Delete “${{ title: subscription.task.title }}”?`,
            message: gt`It will no longer wake the orchestrator.`,
            confirmText: gt`Delete`,
            destructive: true,
            onConfirm: () => void remove(subscription),
          }
        : {
            title: gt`Stop watching #${{ number: subscription.pullRequest.number }}?`,
            message: gt`Reviews, comments and checks will no longer wake this chat.`,
            confirmText: gt`Stop watching`,
            destructive: true,
            onConfirm: () => void remove(subscription),
          },
    );

  if (tasksError !== null && subscriptions.length === 0) return <Note>{tasksError}</Note>;
  if (subscriptions.length === 0) {
    return (
      <Note>
        <T>
          Nothing yet. Ask the orchestrator to check something on a schedule or to watch a pull
          request.
        </T>
      </Note>
    );
  }
  return (
    <ListSection footer={gt`These wake the orchestrator or its agents without a message from you.`}>
      {subscriptions.map((subscription) => {
        if (subscription.kind === "task") {
          const { task } = subscription;
          return (
            <ActionRow
              key={subscription.key}
              icon={
                task.schedule.type === "webhook" ? "bolt.horizontal.circle" : "calendar.badge.clock"
              }
              label={task.title}
              description={describeSchedule(task, timeZone, m, locale)}
              onPress={undefined}
              action={
                canOperate
                  ? {
                      title: gt`Delete`,
                      destructive: true,
                      run: () => confirmRemove(subscription),
                    }
                  : null
              }
            />
          );
        }
        const { pullRequest } = subscription;
        const watcher = agents.find((agent) => agent.threadId === subscription.threadId)?.title;
        return (
          <ActionRow
            key={subscription.key}
            icon={PullRequestGlyph.pullRequest}
            label={
              pullRequest.snapshot
                ? `#${pullRequest.number} ${pullRequest.snapshot.title}`
                : `${pullRequest.repository} #${pullRequest.number}`
            }
            description={
              subscription.threadId === orchestratorThreadId || watcher === undefined
                ? gt`Reviews, comments and checks wake the orchestrator`
                : gt`Reviews, comments and checks wake ${{ title: watcher }}`
            }
            onPress={() => void openPullRequest(pullRequest.url)}
            action={
              canOperate
                ? {
                    title: gt`Stop watching`,
                    destructive: true,
                    run: () => confirmRemove(subscription),
                  }
                : null
            }
          />
        );
      })}
    </ListSection>
  );
}

function ContextFiles({ orchestrator }: { readonly orchestrator: EnvironmentOrchestrator }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, threadId } = orchestrator;
  const context = useEnvironmentQuery(
    orchestratorEnvironment.context({ environmentId, input: { orchestratorThreadId: threadId } }),
  );
  if (context.data === null) {
    return context.error === null ? (
      <View className="items-center pt-6">
        <AppActivityIndicator />
      </View>
    ) : (
      <Note>{context.error}</Note>
    );
  }
  if (context.data.files.length === 0) {
    return (
      <Note>
        <T>
          No files yet. The orchestrator and its agents keep shared plans, decisions and notes here.
        </T>
      </Note>
    );
  }
  return (
    <ListSection footer={gt`Saved in ${{ directory: context.data.directory }}`}>
      {context.data.files.map((file) => (
        <ListRow
          key={file.path}
          icon="doc.text"
          label={file.path}
          description={formatCompactRelativeTime(file.updatedAt, m)}
          problem={unsentLabel(gt, file) ?? undefined}
          onPress={() =>
            navigation.navigate("OrchestratorFile", { environmentId, threadId, path: file.path })
          }
        />
      ))}
    </ListSection>
  );
}
