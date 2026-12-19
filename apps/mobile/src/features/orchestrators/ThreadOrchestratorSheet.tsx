import { QuestionAnswer } from "../threads/NextActions";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  chatTaskStage,
  matchesOrchestratorWork,
  ORCHESTRATOR_WORK_LABELS,
  ORCHESTRATOR_WORK_SECTIONS,
  orchestratorChatStatus,
  orchestratorChatStatusDetail,
  orchestratorDeliveryLabel,
  orchestratorNeedsYouRequestCount,
  orchestratorWorkLabel,
  type OrchestratorWorkItem,
  orchestratorRequestRowCopy,
  taskStageCompactLabel,
  uniqueOrchestratorHistory,
  type EnvironmentOrchestrator,
  type OrchestratorSubscription,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  isGlobalOrchestratorThreadId,
  type OrchestratorHistoryItem,
  type ProjectId,
  type EnvironmentId,
  ORCHESTRATOR_MAX_AGENT_LIMIT,
  type ThreadId,
} from "@t3tools/contracts";
import type { TaskStagePosition } from "@t3tools/shared/taskStages";
import * as Haptics from "expo-haptics";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SearchField } from "../../components/ui/SearchField";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { relativeTime } from "../../lib/time";
import { useNavigateToPullRequest, useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useProject, useProjects, useQuietThreadShell } from "../../state/entities";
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
import {
  environmentThreadDetails,
  orchestratorRequestRowsAtom,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useReturnToThread } from "../threads/thread-inspector-navigation";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { describeSchedule } from "../settings/SettingsScheduledTasksRouteScreen";
import { useTaskStagesOf } from "./taskStages";
import { TaskRow, Evidence, chatDescription, taskIcons } from "./TaskRow";
import { useOrchestratorOwnershipLabel } from "./OrchestratorOwnership";
import { canBeAgent, useSetOrchestratorAgent } from "./useOrchestratorActions";
import { useOrchestratorSubscriptions } from "./useOrchestratorSubscriptions";

type Tab = "chats" | "listening" | "context";

/** Work, subscriptions, and context for a project or the whole environment. */
export function ThreadOrchestratorSheet({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tab?: Tab;
  readonly section?: OrchestratorWorkItem["section"];
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const orchestrator = useOrchestrator(route.params);
  const [tab, setTab] = useState<Tab>(route.params.tab ?? "chats");
  const global = isGlobalOrchestratorThreadId(route.params.threadId);
  const project = useProject(
    orchestrator && {
      environmentId: orchestrator.environmentId,
      projectId: orchestrator.projectId,
    },
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={global ? gt`Global orchestrator` : (project?.title ?? gt`Orchestrator`)}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <ScrollView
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
              <SegmentedControl
                role="tab"
                selected={tab}
                onSelect={setTab}
                options={[
                  { value: "chats", label: gt({ context: "a project's open chats" })`Chats` },
                  {
                    value: "listening",
                    label: gt({ context: "what wakes an orchestrator" })`Listening`,
                  },
                  {
                    value: "context",
                    label: gt({ context: "an orchestrator's shared files" })`Context`,
                  },
                ]}
              />
              {tab === "context" ? (
                <ContextFiles orchestrator={orchestrator} />
              ) : tab === "listening" ? (
                <Listening orchestrator={orchestrator} />
              ) : (
                <Chats orchestrator={orchestrator} initialSection={route.params.section} />
              )}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

function Note(props: { readonly children: ReactNode }) {
  return <Text className="px-2 text-sm text-foreground-muted">{props.children}</Text>;
}

/** A row that opens something, with a menu for its one action beside it. */
function ActionRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly description?: string | undefined;
  readonly ownerTitle?: string | undefined;
  readonly meta?: ReactNode;
  readonly request?: { readonly action: string; readonly detail: string | undefined };
  readonly onPress: (() => void) | undefined;
  readonly action: {
    readonly title: string;
    readonly chatTitle?: string;
    readonly destructive?: boolean;
    readonly run: () => void;
  } | null;
}) {
  const gt = useGT();
  const { action, request } = props;
  const ownershipLabel = useOrchestratorOwnershipLabel(props.ownerTitle ?? null);
  const description = chatDescription(ownershipLabel, props.description);
  return (
    <View className="flex-row items-center bg-grouped-card">
      <View className="min-w-0 flex-1">
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={
            request || props.meta === undefined
              ? [request?.action, props.label, description, request?.detail]
                  .filter(Boolean)
                  .join(", ")
              : undefined
          }
          disabled={props.onPress === undefined}
          onPress={props.onPress}
        >
          <ListRowLayout
            icon={props.icon}
            label={props.label}
            description={description}
            meta={
              request ? (
                <>
                  <ChatReason detail={request.detail} />
                  <Text textRole="footnote" className="font-t3-medium text-accent-foreground">
                    {request.action}
                  </Text>
                </>
              ) : (
                props.meta
              )
            }
          />
        </RowPressable>
      </View>
      {action === null ? null : (
        <Menu
          actions={[
            {
              id: "action",
              title: action.title,
              attributes: { destructive: action.destructive ?? false },
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "action") action.run();
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Actions for ${{ title: action.chatTitle ?? props.label }}`}
            className="size-14 items-center justify-center active:opacity-60"
          >
            <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon" />
          </Pressable>
        </Menu>
      )}
    </View>
  );
}

const stageLabel = (position: TaskStagePosition | null, m: ReturnType<typeof useMessages>) =>
  position === null ? null : taskStageCompactLabel(position, m);

function Chats(props: {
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
  const returnToThread = useReturnToThread();
  const { environmentId, projectId, threadId } = orchestrator;
  const [showActivity, setShowActivity] = useAtom(
    environmentThreadDetails.showOrchestratorActivityAtom(orchestrator),
  );
  const global = isGlobalOrchestratorThreadId(threadId);
  const { ownerByThreadKey, globalByEnvironmentId } = useOrchestratorArrangement();
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const openPullRequest = useNavigateToPullRequest({ replace: true });
  const canSet = useCanSetOrchestratorAgent(environmentId);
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
        <ListSection title={gt({ context: "launches waiting for a free agent" })`Queue`}>
          {queue.map(({ entry, owner }) => (
            <ListRow
              key={entry.threadId}
              label={entry.title}
              description={chatDescription(
                titles.get(owner.projectId),
                owner.title,
                relativeTime(entry.queuedAt, undefined, m),
              )}
              onPress={() => returnToThread({ environmentId, threadId: owner.threadId })}
            />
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
                      relativeTime(item.updatedAt, undefined, m),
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
                {!history
                  ? task?.dependsOn?.map((id) => (
                      <Dependency key={id} environmentId={environmentId} threadId={id} />
                    ))
                  : null}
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
      <ListSection>
        <ListActionRow
          label={showActivity ? gt`Hide background activity` : gt`Show background activity`}
          onPress={() => {
            setShowActivity(!showActivity);
            returnToThread({ environmentId, threadId });
          }}
        />
      </ListSection>
    </>
  );
}

function Dependency({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = { environmentId, threadId };
  const shell = useQuietThreadShell(ref);
  const returnToThread = useReturnToThread();
  if (!shell || shell.archivedAt || shell.deletedAt) return null;
  return <ListActionRow icon="link" label={shell.title} onPress={() => returnToThread(ref)} />;
}

function RequestChatRows({
  chat,
  ownerTitle,
  projectTitle,
  taskStage,
  action,
}: {
  readonly chat: EnvironmentThreadShell;
  readonly ownerTitle: string | undefined;
  readonly projectTitle: string | undefined;
  readonly taskStage: string | null;
  readonly action: Parameters<typeof ActionRow>[0]["action"];
}) {
  const gt = useGT();
  const m = useMessages();
  const returnToThread = useReturnToThread();
  const openPullRequest = useNavigateToPullRequest({ replace: true });
  const requests = useAtomValue(orchestratorRequestRowsAtom(chat));

  if (requests.length === 0) {
    return (
      <ActionRow
        icon="exclamationmark.circle"
        label={chat.title}
        description={chatDescription(projectTitle, taskStage, gt`Open chat`)}
        ownerTitle={ownerTitle}
        onPress={() => returnToThread({ environmentId: chat.environmentId, threadId: chat.id })}
        action={action}
      />
    );
  }

  const grouped = requests.every(
    ({ source }) => source.id !== chat.id || source.environmentId !== chat.environmentId,
  );
  return (
    <View>
      {grouped && (
        <Text textRole="footnote" className="px-4 pt-3 font-t3-medium text-foreground-muted">
          {chatDescription(chat.title, taskStage)}
        </Text>
      )}
      {requests.map((request, index) => {
        const { source, status, detail, timelineItemId } = request;
        const ref = { environmentId: source.environmentId, threadId: source.id };
        const copy = orchestratorRequestRowCopy(request, m);
        const sourceIsChat = source.id === chat.id && source.environmentId === chat.environmentId;
        return (
          <View key={threadKey(ref)}>
            <ActionRow
              icon={
                status.phase === "question" && !request.userOnly
                  ? "questionmark.bubble"
                  : "exclamationmark.circle"
              }
              label={source.title}
              ownerTitle={ownerTitle}
              description={chatDescription(
                sourceIsChat ? taskStage : null,
                copy.kind,
                copy.count,
                projectTitle,
              )}
              request={{
                action: copy.action,
                detail:
                  status.phase === "question" && !request.userOnly && request.questions.length
                    ? undefined
                    : detail,
              }}
              onPress={() => {
                void Haptics.selectionAsync();
                if (status.phase === "ci-approval") {
                  void openPullRequest(status.pr.url, {
                    environmentId: source.environmentId,
                    projectId: source.projectId,
                  });
                } else {
                  if (timelineItemId !== null)
                    requestThreadMessageJump(threadKey(ref), timelineItemId);
                  returnToThread(ref);
                }
              }}
              action={index === 0 && action !== null ? { ...action, chatTitle: chat.title } : null}
            />
            {request.questions.map((prompt) => (
              <QuestionAnswer key={prompt.requestId} threadRef={ref} request={prompt} />
            ))}
          </View>
        );
      })}
    </View>
  );
}

function ChatReason({ detail }: { readonly detail: string | undefined }) {
  return detail ? (
    <Text textRole="footnote" className="text-foreground-muted">
      {detail}
    </Text>
  ) : null;
}

/** How many agents work at once, and the launches waiting for one of them to finish. */
function Queue({ orchestrator }: { readonly orchestrator: EnvironmentOrchestrator }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, agentLimit, queue = [] } = orchestrator;
  const canSet = useCanSetOrchestratorAgent(environmentId);
  const setAgent = useSetOrchestratorAgent();
  const setLimit = useAtomCommand(orchestratorEnvironment.setAgentLimit, { reportFailure: false });
  // Older servers have no queue.
  if (agentLimit === undefined) return null;
  const change = async (next: number) => {
    void Haptics.selectionAsync();
    const result = await setLimit({
      environmentId,
      input: { orchestratorThreadId: orchestrator.threadId, agentLimit: next },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not change how many agents work at once`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };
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
            onPress={() => void change(agentLimit - 1)}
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
            onPress={() => void change(agentLimit + 1)}
          >
            <SymbolView name="plus" size={16} tintColorClassName="accent-icon" />
          </Pressable>
        ) : null}
      </View>
      {queue.map((entry) => (
        <ActionRow
          key={entry.threadId}
          icon="clock"
          label={entry.title}
          description={chatDescription(
            gt({ context: "a launch waiting for a free agent" })`Queued`,
            relativeTime(entry.queuedAt, undefined, m),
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
          description={relativeTime(file.updatedAt, undefined, m)}
          onPress={() =>
            navigation.navigate("OrchestratorFile", { environmentId, threadId, path: file.path })
          }
        />
      ))}
    </ListSection>
  );
}
