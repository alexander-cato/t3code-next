import { QuestionAnswer } from "../thread/NextActions.tsx";
import { pendingTasksAtom, launchingChatsAtom, sendingWorkAtom } from "../../state/threadOutbox.ts";
import { PendingTaskRow } from "../home/PendingTaskRow.tsx";
import { useThreadInspectorPreviewOpener } from "../thread/threadInspectorContext.ts";
import { ThreadAgentFamily } from "../thread/ThreadAgentsScreen.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { filterGroup, filterMenu } from "../../ui/NavigationBar.tsx";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  selectWorkDependencies,
  workBranches,
  WAITING_ON,
  type WorkBranch,
  type WorkWait,
  matchesOrchestratorWork,
  chatNeedsYouRequestCount,
  orchestratorInbox,
  ORCHESTRATOR_WORK_LABELS,
  ORCHESTRATOR_WORK_SECTIONS,
  orchestratorDeliveryLabel,
  orchestratorEvidenceLabel,
  orchestratorQueue,
  launchState,
  orchestratorRequestRowCopy,
  taskStageCompactLabel,
  orchestratorWorkLabel,
  projectWorkStateLabel,
  type ProjectWorkReceipts,
  projectWorkPage,
  PROJECT_TASK_STATES,
  projectTaskStateLabel,
  projectRowStatus,
  projectStandingKey,
  projectTaskDetails,
  type OrchestratorWorkItem,
  uniqueOrchestratorHistory,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  selectEnvironmentQueryTimestamp,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  isGlobalOrchestratorThreadId,
  type OrchestratorHistoryItem,
  type OrchestratorTask,
  type ProjectId,
  type ProjectTask,
  type ProjectTaskCursor,
  type ProjectTaskState,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  orchestratorEnvironmentIdsAtom,
  orchestratorRequestRowsAtom,
  useOwnedThreadStage,
  useTasksProjectId,
  orchestrators,
} from "../../state/orchestrators.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { textDirection } from "@t3tools/shared/textDirection";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { openThreadPullRequest } from "../thread/git/threadGit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

const description = (...parts: ReadonlyArray<string | null | undefined>) =>
  parts.filter(Boolean).join(" · ");

export function OrchestratorsScreen() {
  const ref = useRoute().params as DetailRoutes["Orchestrators"];
  const theme = useTheme();
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {ref ? <Work thread={ref} /> : <Directory />}
    </View>
  );
}

function Directory() {
  const m = useMessages();
  const ids = useAtomValue(orchestratorEnvironmentIdsAtom);
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const { globalByEnvironmentId, orchestrators: leads } = useAtomValue(
    orchestrators.arrangementAtom,
  );
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) =>
      (!project.isScratch || globalByEnvironmentId.has(project.environmentId)) &&
      ids.includes(project.environmentId) &&
      (project.archivedAt == null ||
        globalByEnvironmentId.get(project.environmentId)?.projectId === project.id ||
        leads.some(
          (lead) => lead.environmentId === project.environmentId && lead.projectId === project.id,
        )),
  );
  return (
    <ScrollPage paddingTop={16} paddingHorizontal={16} paddingBottom={24} gap={20}>
      {projects.length === 0 ? <Note text={m(msg("No projects"))} /> : null}
      {ids.map((id) => {
        const environment = environments.get(id);
        const live = projects.filter((project) => project.environmentId === id);
        return !environment || !live.length ? null : (
          <EnvironmentRows
            key={id}
            environmentId={id}
            title={environment.entry.target.label}
            connected={environment.connection.phase === "connected"}
            projects={live}
          />
        );
      })}
    </ScrollPage>
  );
}

function EnvironmentRows(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly connected: boolean;
  readonly projects: readonly EnvironmentProject[];
}) {
  const { environmentId, projects } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const canCreate = useAtomValue(orchestrators.open.permissionAtom(environmentId));
  const arrangement = useAtomValue(orchestrators.arrangementAtom);
  const global = arrangement.globalByEnvironmentId.get(environmentId);
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const now = useNowMinuteMs();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const standings = useAtomValue(orchestrators.projectStandingsAtom);
  const openWorking = useOpenWorkThread();
  const theme = useTheme();
  const byId = new Map(
    shells.filter((chat) => chat.environmentId === environmentId).map((chat) => [chat.id, chat]),
  );
  const requests = new Map<ProjectId, number>();
  let total = 0;
  for (const chat of orchestratorInbox(
    shells.filter((entry) => entry.environmentId === environmentId),
    new Date(now).toISOString(),
    new Set(canWrite ? [environmentId] : []),
  )) {
    const count = chatNeedsYouRequestCount(chat);
    total += count;
    if (isGlobalOrchestratorThreadId(chat.id)) continue;
    const owner = arrangement.ownerByThreadKey.get(threadKey({ environmentId, threadId: chat.id }));
    const id = owner?.projectId ?? chat.projectId;
    requests.set(id, (requests.get(id) ?? 0) + count);
  }
  const inbox = (count: number) => description(m(ORCHESTRATOR_WORK_LABELS.inbox), String(count));
  const leads = new Map(
    arrangement.orchestrators
      .filter((lead) => lead.environmentId === environmentId)
      .map((lead) => [lead.projectId, lead.threadId]),
  );
  const workingControl = (project: EnvironmentProject) => {
    if (!read || requests.has(project.id)) return null;
    const lead = leads.get(project.id);
    const shell = lead && byId.get(lead);
    const status = projectRowStatus(
      standings.get(projectStandingKey({ environmentId, projectId: project.id })),
      shell ? { shell } : null,
      { canWriteSourceControl: canWrite },
    );
    const threads = status?.kind === "working" ? status.threads : undefined;
    const first = threads?.[0];
    if (!threads || !first) return null;
    const label = description(projectTaskStateLabel("working", m), String(threads.length));
    const select = (id: string) => {
      const target = byId.get(ThreadId.make(id));
      if (target)
        openWorking({
          environmentId: target.environmentId,
          threadId: target.id,
          title: target.title,
          subtitle: project.title,
        });
    };
    return (
      <View
        layout={{
          maxWidth: "36%",
          minWidth: 48,
          minHeight: 48,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          fontSize={14}
          lineHeight={18}
          color={theme.primaryText}
          numberOfLines={2}
          textAlign="center"
        >
          {label}
        </Text>
        <MenuOverlay
          accessibilityTitle={description(
            label,
            threads.length === 1 ? first.title : m(msg("Select a thread")),
          )}
          items={threads.map(({ id, title }) => ({ id, title, on: false, group: label }))}
          {...(threads.length === 1 ? { onPress: () => select(first.id) } : {})}
          onSelect={select}
        />
      </View>
    );
  };
  const [opening, setOpening] = useState(false);
  const open = async (project: EnvironmentProject, known: ThreadId | undefined, all = false) => {
    if (opening) return;
    let threadId = known;
    if (!threadId) {
      if (!canCreate || !props.connected) return;
      setOpening(true);
      const result = await runAtomCommand(appAtomRegistry, orchestrators.open, {
        environmentId,
        input: { projectId: project.id, ...(all ? { global: true } : {}) },
      });
      setOpening(false);
      if (result._tag !== "Success") {
        if (!isAtomCommandInterrupted(result))
          void showAlert(
            m(msg("Could not open the orchestrator")),
            errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
          );
        return;
      }
      threadId = result.value.threadId;
    }
    navigation.push("Thread", {
      environmentId,
      threadId,
      title: all ? m(msg("Global orchestrator")) : m(msg("Orchestrator")),
      subtitle: all ? m(msg("All projects")) : project.title,
    });
  };
  const live = projects.filter((project) => project.archivedAt == null);
  const host = global ? projects[0] : (live.find((project) => !project.isScratch) ?? live[0]);
  return (
    <GroupedSection title={props.title}>
      {global !== undefined && host ? (
        <GroupedRow
          title={m(msg("Global orchestrator"))}
          subtitle={total ? inbox(total) : m(msg("All projects"))}
          icon="globe"
          chevron
          disabled={opening || (!global && (!canCreate || !props.connected))}
          onPress={() => void open(host, global?.threadId, true)}
        />
      ) : null}
      {projects
        .filter(
          (project) => !project.isScratch && (project.archivedAt == null || leads.has(project.id)),
        )
        .map((project) => (
          <View key={project.id} layout={{ flexDirection: "row", alignItems: "center" }}>
            <View layout={{ flex: 1 }}>
              <GroupedRow
                title={project.title}
                {...(requests.has(project.id)
                  ? { subtitle: inbox(requests.get(project.id)!) }
                  : {})}
                icon="folder"
                chevron
                disabled={opening || (!leads.has(project.id) && (!canCreate || !props.connected))}
                onPress={() => void open(project, leads.get(project.id))}
              />
            </View>
            {workingControl(project)}
            {global !== undefined && read ? (
              <View layout={{ maxWidth: "44%" }}>
                <Button
                  compact
                  tone="text"
                  label={m(msg("Work"))}
                  onPress={() =>
                    leads.has(project.id)
                      ? navigation.push("Orchestrators", {
                          environmentId,
                          threadId: leads.get(project.id)!,
                        })
                      : navigation.push("ProjectTasks", { environmentId, projectId: project.id })
                  }
                />
              </View>
            ) : null}
          </View>
        ))}
    </GroupedSection>
  );
}

function Note({ text }: { readonly text: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 14, paddingRight: 14 }}
    >
      {text}
    </Text>
  );
}

export function ThreadAgentsScreen(props?: { readonly inspector?: ScopedThreadRef }) {
  const route = useRoute().params as DetailRoutes["ThreadAgents"];
  const thread = props?.inspector ?? route;
  const m = useMessages();
  const read = useEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope);
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(thread));
  const projectId = useTasksProjectId(thread, shell?.projectId ?? null);
  if (!read) return <Note text={m(msg("Not available on this environment"))} />;
  if (!projectId) return <ThreadAgentFamily inspector={props?.inspector} />;
  return (
    <ProjectWork projectRef={{ environmentId: thread.environmentId, projectId }}>
      <ThreadAgentFamily key={threadKey(thread)} inspector={props?.inspector} embedded />
    </ProjectWork>
  );
}

function Work({ thread }: { readonly thread: ScopedThreadRef }) {
  const m = useMessages();
  const [showActivity, setShowActivity] = useAtom(
    environmentThreadDetails.showOrchestratorActivityAtom(thread),
  );
  const { environmentId, threadId } = thread;
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const work = useAtomValue(orchestrators.workAtom(thread, canWrite));
  const arrangement = useAtomValue(orchestrators.arrangementAtom);
  const global = isGlobalOrchestratorThreadId(threadId);
  const lead = global
    ? arrangement.globalByEnvironmentId.get(environmentId)
    : arrangement.orchestrators.find(
        (row) => row.environmentId === environmentId && row.threadId === threadId,
      );
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const titles = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openThread = useOpenWorkThread();
  const queue = orchestratorQueue(thread, arrangement, work);
  const projectWork = !global && arrangement.globalByEnvironmentId.has(environmentId);
  const [section, setSection] = useState<OrchestratorWorkItem["section"]>(() =>
    projectWork
      ? "progress"
      : (ORCHESTRATOR_WORK_SECTIONS.find(
          (key) =>
            work.some((item) => item.section === key) || (key === "progress" && queue.length > 0),
        ) ?? "inbox"),
  );
  const [search, setSearch] = useState("");
  const query = section === "history" ? search.trim().slice(0, 256) : "";
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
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
  const remote =
    connected && section === "history" && arrangement.globalByEnvironmentId.has(environmentId);
  if (!canRead || !lead || lead.threadId !== threadId)
    return (
      <Note text={m(msg("This orchestrator is not available. It may be archived or offline."))} />
    );
  const tabs = (
    <>
      <SegmentedControl
        options={ORCHESTRATOR_WORK_SECTIONS.filter(
          (key) => !projectWork || key === "history" || key === "progress",
        ).map((key) => ({
          value: key,
          label:
            projectWork && key === "progress" ? m(msg("Work")) : m(ORCHESTRATOR_WORK_LABELS[key]),
        }))}
        selected={section}
        onSelect={(value) => {
          setSearch("");
          setSection(value);
        }}
        compact
      />
      <Button
        tone="text"
        label={
          showActivity ? m(msg("Hide background activity")) : m(msg("Show background activity"))
        }
        onPress={() => {
          setShowActivity(!showActivity);
          navigation.goBack();
        }}
      />
    </>
  );
  if (projectWork && section !== "history")
    return (
      <ProjectWork projectRef={lead} header={tabs}>
        <ThreadAgentFamily inspector={thread} embedded />
      </ProjectWork>
    );
  return (
    <>
      <NavigationBar
        key={section === "history" ? "history" : "work"}
        title={{
          text: global ? m(msg("Global orchestrator")) : (titles.get(lead.projectId) ?? lead.title),
        }}
        {...(section === "history"
          ? {
              search: {
                placeholder: m(msg("Search history")),
                debounceMs: 200,
                onChange: setSearch,
              },
            }
          : {})}
      />
      {remote ? (
        <History
          key={query}
          thread={thread}
          query={query}
          titles={titles}
          work={work}
          matches={matches}
          tabs={tabs}
        />
      ) : (
        <ScrollPage lazy paddingTop={12} paddingHorizontal={16} paddingBottom={24} gap={12}>
          {tabs}
          {section === "progress" && <ThreadAgentFamily inspector={thread} embedded />}
          {!connected ? <Note text={m(msg("Environment offline"))} /> : null}
          {section === "progress"
            ? queue.map(({ entry, owner }) => (
                <GroupedSection key={entry.threadId}>
                  <GroupedRow
                    title={entry.title}
                    subtitle={description(
                      projectTaskStateLabel(launchState(entry), m),
                      titles.get(owner.projectId),
                    )}
                    {...(global
                      ? {
                          chevron: true,
                          onPress: () =>
                            openThread({
                              environmentId,
                              threadId: owner.threadId,
                              title: owner.title,
                              subtitle: titles.get(owner.projectId) ?? "",
                            }),
                        }
                      : {})}
                  />
                  {entry.task?.dependsOn?.length ? (
                    <WorkDependencies
                      environmentId={environmentId}
                      threadId={entry.threadId}
                      task={entry.task}
                    />
                  ) : null}
                  <CancelLaunch
                    environmentId={environmentId}
                    threadId={entry.threadId}
                    title={entry.title}
                  />
                </GroupedSection>
              ))
            : null}
          {matches.map((item) => (
            <WorkRow key={item.chat.id} item={item} project={titles.get(item.projectId) ?? ""} />
          ))}
          {connected && !matches.length && !(section === "progress" && queue.length) ? (
            <Note
              text={
                section === "inbox"
                  ? m(msg("Nothing needs you right now."))
                  : m(msg("No chats in this state now."))
              }
            />
          ) : null}
        </ScrollPage>
      )}
    </>
  );
}

function CancelLaunch({
  environmentId,
  threadId,
  title,
}: ScopedThreadRef & { readonly title: string }) {
  const m = useMessages();
  const theme = useTheme();
  const allowed = useAtomValue(orchestrators.setAgent.permissionAtom(environmentId));
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const [pending, setPending] = useState(false);
  if (!allowed || !connected) return null;
  const label = m(msg("Remove from queue"));
  const cancel = async () => {
    if (pending) return;
    setPending(true);
    try {
      if (
        !(await confirmAlert({
          title: label,
          message: title,
          confirmTitle: label,
          destructive: true,
        }))
      )
        return;
      const result = await runAtomCommand(appAtomRegistry, orchestrators.setAgent, {
        environmentId,
        input: { threadId, orchestratorThreadId: null, queuedOnly: true },
      });
      if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
        void showAlert(
          m(msg("Could not remove the chat")),
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
        );
      }
    } finally {
      setPending(false);
    }
  };
  return (
    <GroupedRow
      title={label}
      tint={theme.danger}
      disabled={pending}
      onPress={() => void cancel()}
    />
  );
}

function useOpenWorkThread() {
  const preview = useThreadInspectorPreviewOpener();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (target: ScopedThreadRef & { readonly title: string; readonly subtitle: string }) => {
    if (preview) {
      const { environmentId, threadId, title } = target;
      preview({ type: "thread", environmentId, threadId, title, fromAgents: true });
    } else {
      navigation.push("Thread", target);
    }
  };
}

function WorkRow({
  item,
  project,
}: {
  readonly item: OrchestratorWorkItem;
  readonly project: string;
}) {
  const { chat, task } = item;
  const owner = useAtomValue(orchestrators.arrangementAtom, ({ ownerByThreadKey }) =>
    ownerByThreadKey.get(threadKey({ environmentId: chat.environmentId, threadId: chat.id })),
  );
  const stage = useOwnedThreadStage(chat, owner !== undefined);
  const m = useMessages();
  const openThread = useOpenWorkThread();
  const now = useNowMinuteMs();
  const scope = isGlobalOrchestratorThreadId(chat.id) ? m(msg("All projects")) : project;
  const open = () =>
    openThread({
      environmentId: chat.environmentId,
      threadId: chat.id,
      title: chat.title,
      subtitle: project,
    });
  return (
    <GroupedSection>
      {item.section === "inbox" ? (
        <Requests
          chat={item.chat}
          fallback={orchestratorWorkLabel(item, m)}
          project={scope}
          onOpen={open}
        />
      ) : (
        <GroupedRow
          title={isGlobalOrchestratorThreadId(chat.id) ? m(msg("Global orchestrator")) : chat.title}
          subtitle={description(
            scope,
            orchestratorWorkLabel(item, m),
            stage && !task ? taskStageCompactLabel(stage, m) : null,
            formatCompactRelativeTime(item.updatedAt, m, now),
          )}
          chevron
          onPress={open}
        />
      )}
      {owner ? (
        <View layout={{ paddingTop: 8, paddingBottom: 8 }}>
          <Note text={m(msg`Owned by ${{ orchestrator: owner.title }}`)} />
        </View>
      ) : null}
      {task ? (
        <Delivery
          task={task}
          label={orchestratorDeliveryLabel(item, m)}
          next={item.section !== "history"}
        />
      ) : null}
      {item.section !== "history" && task?.dependsOn?.length ? (
        <WorkDependencies environmentId={chat.environmentId} threadId={chat.id} task={task} />
      ) : null}
    </GroupedSection>
  );
}

// Nitro has no layout direction prop. Read the device locale independently of catalog fallback.
function deviceLayoutIsRtl() {
  try {
    const tag = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof Intl.Locale === "function") {
      const locale: Intl.Locale & {
        getTextInfo?: () => { direction?: string | undefined };
        textInfo?: { direction?: string | undefined };
      } = new Intl.Locale(tag);
      const info = locale.getTextInfo?.() ?? locale.textInfo;
      if (info) return info.direction === "rtl";
      const script = locale.maximize?.().script;
      if (script) return /^(Arab|Hebr|Thaa|Syrc|Nkoo|Adlm|Rohg)$/.test(script);
    }
    return /^(ar|fa|he|iw|ur|ps|dv|yi|ckb)(-|$)|-(Arab|Hebr|Thaa|Syrc)(-|$)/i.test(tag);
  } catch {
    return false;
  }
}

function WorkDependencies(root: WorkWait) {
  const m = useMessages();
  const theme = useTheme();
  const openThread = useOpenWorkThread();
  const read = useEnvironmentScope(root.environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(root.environmentId, AuthSourceControlWriteScope);
  const index = useAtomValue(orchestrators.workDependenciesAtom(root.environmentId), (value) =>
    read ? selectWorkDependencies(value, root) : null,
  );
  const [expanded, setExpanded] = useState<readonly ThreadId[]>([]);
  if (!read || !index) return null;
  const branches = workBranches(index, root, expanded, canWrite, m);
  if (!branches.length) return null;
  const heading = m(WAITING_ON);
  const rtl = deviceLayoutIsRtl();
  const flexDirection = rtl ? "row-reverse" : "row";
  const background = theme.tertiary;

  function list(rows: readonly WorkBranch[], depth: number): ReactNode {
    return rows.map(({ id, target, title, status, state, toggle, children }, i) => {
      const icon =
        state === "needs-you"
          ? "exclamationmark.circle"
          : state === "blocked" || state === "stopped"
            ? "exclamationmark.triangle"
            : state === "working"
              ? "circle.dashed"
              : state === "ready"
                ? "arrow.up.circle"
                : state === "queued"
                  ? "list.number"
                  : "clock";
      const open = children.length > 0;
      return (
        <View key={id} layout={{ flexDirection }}>
          <View layout={{ width: 16, alignItems: rtl ? "flex-end" : "flex-start" }}>
            <View layout={{ width: 1, height: 18 }} style={{ background }} />
            <View layout={{ width: 11, height: 1 }} style={{ background }} />
            {i + 1 < rows.length && <View layout={{ width: 1, flex: 1 }} style={{ background }} />}
          </View>
          <View layout={{ flex: 1 }}>
            <View layout={{ flexDirection, alignItems: "flex-start" }}>
              <View layout={{ flexDirection, flex: 1, gap: 6, minHeight: 44, paddingVertical: 6 }}>
                <View layout={{ paddingTop: 4 }}>
                  <Icon
                    name={icon}
                    size={15}
                    color={state === "blocked" ? theme.danger : theme.secondary}
                  />
                </View>
                <View layout={{ flex: 1 }}>
                  <Text
                    fontSize={15}
                    lineHeight={19}
                    numberOfLines={0}
                    textAlign={textDirection(title) === "rtl" ? "end" : "start"}
                    color={target ? theme.primaryText : theme.secondary}
                  >
                    {title}
                  </Text>
                  <Text
                    fontSize={13}
                    lineHeight={17}
                    numberOfLines={0}
                    color={theme.secondary}
                    textAlign={rtl ? "end" : "start"}
                  >
                    {status}
                  </Text>
                </View>
                {target && (
                  <MenuOverlay
                    accessibilityTitle={`${title}, ${status}`}
                    items={[]}
                    onSelect={() => {}}
                    onPress={() => openThread({ ...target, title, subtitle: status })}
                  />
                )}
              </View>
              {toggle && (
                <View
                  layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                >
                  <Icon
                    name={open ? "chevron.up" : "chevron.down"}
                    size={14}
                    color={theme.primaryText}
                  />
                  <MenuOverlay
                    accessibilityTitle={toggle.label}
                    items={[]}
                    onSelect={() => {}}
                    onPress={() => setExpanded(toggle.path)}
                  />
                </View>
              )}
            </View>
            {open && (
              <View
                layout={{
                  marginLeft: !rtl && depth >= 3 ? -16 : 0,
                  marginRight: rtl && depth >= 3 ? -16 : 0,
                }}
              >
                {list(children, depth + 1)}
              </View>
            )}
          </View>
        </View>
      );
    });
  }
  return (
    <View layout={{ paddingHorizontal: 18, paddingVertical: 6 }}>
      <Text fontSize={14} lineHeight={20} color={theme.secondary} textAlign={rtl ? "end" : "start"}>
        {heading}
      </Text>
      {list(branches, 0)}
    </View>
  );
}

function Requests({
  chat,
  fallback,
  project,
  onOpen,
}: {
  readonly chat: OrchestratorWorkItem["chat"];
  readonly fallback: string;
  readonly project: string;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const openThread = useOpenWorkThread();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const requests = useAtomValue(orchestratorRequestRowsAtom(chat));
  if (!requests.length)
    return (
      <GroupedRow
        title={chat.title}
        subtitle={description(project, fallback)}
        chevron
        onPress={onOpen}
      />
    );
  return (
    <>
      {requests.map((request) => {
        const { source, status } = request;
        const copy = orchestratorRequestRowCopy(request, m);
        const { environmentId, projectId } = source;
        return (
          <View key={threadKey({ environmentId, threadId: source.id })}>
            <GroupedRow
              title={description(copy.action, source.title)}
              subtitle={description(
                project,
                copy.kind,
                copy.count,
                status.phase === "question" && !request.userOnly && request.questions.length
                  ? undefined
                  : request.detail,
              )}
              chevron
              onPress={() => {
                if (status.phase === "ci-approval")
                  openThreadPullRequest(navigation, { environmentId, projectId }, status.pr.url);
                else
                  openThread({
                    environmentId,
                    threadId: source.id,
                    title: source.title,
                    subtitle: project,
                  });
              }}
            />
            {request.questions.map((prompt) => (
              <QuestionAnswer
                key={prompt.requestId}
                threadRef={{ environmentId, threadId: source.id }}
                request={prompt}
              />
            ))}
          </View>
        );
      })}
    </>
  );
}

function Delivery({
  task,
  label,
  next,
}: {
  readonly task: OrchestratorTask;
  readonly label: string | null;
  readonly next?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const latest = task.evidence.at(-1);
  const now = useNowMinuteMs();
  return (
    <View layout={{ paddingTop: 10, paddingBottom: 10, gap: 6 }}>
      {label ? <Note text={label} /> : null}
      {next ? (
        <Note
          text={description(
            m(msg({ context: "label before a task's next step" })`Next`),
            task.nextAction,
          )}
        />
      ) : null}
      {latest ? (
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ gap: 5, paddingLeft: 14, paddingRight: 14, paddingTop: 6, paddingBottom: 6 }}
        >
          {(expanded ? task.evidence : [latest]).map((proof) => (
            <Text
              key={`${proof.stage}:${proof.target ?? ""}:${proof.at}`}
              color={theme.primary}
              fontSize={14}
              numberOfLines={expanded ? 0 : 1}
            >
              {description(
                orchestratorEvidenceLabel(proof.stage, m),
                proof.target,
                proof.detail,
                expanded ? formatCompactRelativeTime(proof.at, m, now) : null,
              )}
            </Text>
          ))}
        </Pressable>
      ) : null}
    </View>
  );
}

function History(props: {
  readonly thread: ScopedThreadRef;
  readonly query: string;
  readonly titles: ReadonlyMap<ProjectId, string>;
  readonly work: readonly OrchestratorWorkItem[];
  readonly matches: readonly OrchestratorWorkItem[];
  readonly tabs: ReactNode;
}) {
  const { environmentId, threadId: orchestratorThreadId } = props.thread;
  const [offset, setOffset] = useState(0);
  const [previous, setPrevious] = useState<readonly OrchestratorHistoryItem[]>([]);
  const history = orchestrators.history({
    environmentId,
    input: { orchestratorThreadId, query: props.query, offset },
  });
  const result = useAtomValue(history);
  const retry = useAtomRefresh(history);
  const page = AsyncResult.getOrElse(result, () => null);
  const rows = uniqueOrchestratorHistory(props.work, [...previous, ...(page?.items ?? [])]);
  const next = page?.nextOffset;
  const ordered = [...props.matches, ...rows].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const m = useMessages();
  return (
    <ScrollPage paddingTop={12} paddingHorizontal={16} paddingBottom={24} gap={12}>
      {props.tabs}
      {ordered.map((row) =>
        "chat" in row ? (
          <WorkRow key={row.chat.id} item={row} project={props.titles.get(row.projectId) ?? ""} />
        ) : (
          <TaskCard
            key={row.threadId}
            environmentId={environmentId}
            row={row}
            project={props.titles.get(row.projectId) ?? ""}
          />
        ),
      )}
      {result._tag === "Failure" ? (
        <GroupedRow
          title={m(msg("Retry"))}
          subtitle={
            errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again."))
          }
          onPress={retry}
        />
      ) : result.waiting ? (
        <Note text={m(msg("Loading…"))} />
      ) : next != null ? (
        <GroupedRow
          title={m(msg("Show more"))}
          onPress={() => {
            setPrevious(rows);
            setOffset(next);
          }}
        />
      ) : ordered.length === 0 ? (
        <Note text={m(msg("No matching chats"))} />
      ) : null}
    </ScrollPage>
  );
}

export function TaskCard({
  row,
  environmentId,
  project,
}: {
  readonly row: OrchestratorHistoryItem | ProjectTask;
  readonly environmentId: EnvironmentId;
  readonly project: string;
}) {
  const openThread = useOpenWorkThread();
  const theme = useTheme();
  const m = useMessages();
  const now = useNowMinuteMs();
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const canRestore = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && connected;
  const item = "state" in row ? row : null;
  const shell = useAtomValue(
    environmentThreadShells.quietThreadShellAtom({ environmentId, threadId: row.threadId }),
  );
  const archived = row.archived === true || item?.state === "archived";
  const open = async () => {
    const { threadId, title } = row;
    if (archived) {
      if (
        !canRestore ||
        !(await confirmAlert({
          title: m(msg`Unarchive ${{ title }}`),
          message: "",
          confirmTitle: m(msg({ context: "verb, swipe action" })`Unarchive`),
        }))
      )
        return;
      const restored = await runAtomCommand(appAtomRegistry, threadEnvironment.unarchive, {
        environmentId,
        input: { threadId },
      });
      if (restored._tag !== "Success") {
        if (!isAtomCommandInterrupted(restored))
          void showAlert(
            m(msg("Could not unarchive thread")),
            errorDisplayMessage(squashAtomCommandFailure(restored), m) ?? m(msg("Try again.")),
          );
        return;
      }
    }
    openThread({
      environmentId,
      threadId: item?.queuedLaunch ? item.ownerThreadId : threadId,
      title: item?.queuedLaunch ? (item.ownerTitle ?? m(msg("Orchestrator"))) : title,
      subtitle: project,
    });
  };
  const details = item ? projectTaskDetails(item, m).join(" · ") : null;
  const owner =
    item && !item.userStarted && item.ownerThreadId !== item.threadId
      ? m(msg`Owned by ${{ orchestrator: item.ownerTitle ?? m(msg("Orchestrator")) }}`)
      : item?.userStarted
        ? m(msg("You"))
        : null;
  return (
    <GroupedSection>
      {item?.state === "needs-you" && shell ? (
        <Requests
          chat={shell}
          project={description(project, owner)}
          fallback={projectWorkStateLabel(item, m)}
          onOpen={() => void open()}
        />
      ) : (
        <GroupedRow
          title={row.title}
          {...(item?.state === "needs-you"
            ? { icon: "exclamationmark.circle", iconColor: theme.warningForeground }
            : item?.state === "blocked"
              ? { icon: "exclamationmark.triangle", iconColor: theme.danger }
              : {})}
          subtitle={description(
            item ? projectWorkStateLabel(item, m) : archived ? m(msg("Archived")) : null,
            item ? owner : project,
            formatCompactRelativeTime(row.updatedAt, m, now),
          )}
          disabled={archived && !canRestore}
          chevron
          onPress={() => void open()}
        />
      )}
      {row.task ? (
        <Delivery
          task={row.task}
          label={details ?? orchestratorDeliveryLabel(row, m)}
          next={item !== null && item.state !== "complete" && item.state !== "stopped" && !archived}
        />
      ) : details ? (
        <View layout={{ paddingTop: 8, paddingBottom: 8 }}>
          <Note text={details} />
        </View>
      ) : null}
      {!archived && item && item.state !== "complete" && item.state !== "stopped" ? (
        <WorkDependencies environmentId={environmentId} threadId={row.threadId} task={item.task} />
      ) : null}
      {item?.queuedLaunch ? (
        <CancelLaunch environmentId={environmentId} threadId={row.threadId} title={row.title} />
      ) : null}
    </GroupedSection>
  );
}

const NO_PAGE = Atom.make(AsyncResult.initial<never>());

export function ProjectTasksScreen() {
  const ref = useRoute().params as DetailRoutes["ProjectTasks"];
  return <ProjectWork projectRef={ref} />;
}

export function ProjectWork({
  projectRef: ref,
  children,
  header,
}: {
  readonly header?: ReactNode;
  readonly projectRef: ScopedProjectRef;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, projectId } = ref;
  const project = useAtomValue(environmentProjects.projectAtom({ environmentId, projectId }));
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const supported = useAtomValue(orchestrators.arrangementAtom, (all) =>
    all.globalByEnvironmentId.has(environmentId),
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const [state, setState] = useState<ProjectTaskState | "all">("all");
  const [search, setSearch] = useState("");
  const query = search.trim().slice(0, 256);
  const title = project?.title ?? m(msg("Work"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: title,
          subtitle: state === "all" ? m(msg("Work")) : projectTaskStateLabel(state, m),
        }}
        search={{ placeholder: m(msg("Search tasks")), debounceMs: 180, onChange: setSearch }}
        filters={filterMenu([
          filterGroup<ProjectTaskState | "all">(
            m(msg("Status")),
            [
              { value: "all", label: m(msg("All states")) },
              ...PROJECT_TASK_STATES.map((value) => ({
                value,
                label: projectTaskStateLabel(value, m),
              })),
            ],
            state,
            setState,
          ),
        ])}
      />
      {header}
      {canRead && supported ? (
        <TaskPages
          key={JSON.stringify([environmentId, projectId])}
          projectRef={ref}
          connected={connected}
          title={title}
          state={state}
          query={query}
        >
          {children}
        </TaskPages>
      ) : (
        <GroupedRow
          title={
            connected ? m(msg("Not available on this environment")) : m(msg("Environment offline"))
          }
        />
      )}
    </View>
  );
}

function TaskPages({
  children,
  connected,
  projectRef: { environmentId, projectId },
  state,
  title,
  query,
}: {
  readonly children?: ReactNode;
  readonly connected: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly state: ProjectTaskState | "all";
  readonly query: string;
  readonly title: string;
}) {
  const m = useMessages();
  const [cursors, setCursors] = useState<readonly ProjectTaskCursor[]>([]);
  const filterKey = JSON.stringify([state, query]);
  const [previousFilter, setPreviousFilter] = useState(filterKey);
  if (previousFilter !== filterKey) {
    setPreviousFilter(filterKey);
    setCursors([]);
  }
  const cursor = previousFilter === filterKey ? cursors.at(-1) : undefined;
  const [receipts, setReceipts] = useState<ProjectWorkReceipts>(() => new Map());
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const request =
    connected && focused && foreground
      ? orchestrators.projectTasks({
          environmentId,
          input: {
            projectId,
            query,
            ...(state === "all" ? {} : { state }),
            ...(cursor ? { cursor } : {}),
          },
        })
      : NO_PAGE;
  const result = useAtomValue(request);
  const retry = useAtomRefresh(request);
  const page = AsyncResult.getOrElse(result, () => null);
  const standings = useAtomValue(orchestrators.projectStandingsAtom);
  const arrangement = useAtomValue(orchestrators.arrangementAtom);
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const pending = new Map(
    useAtomValue(pendingTasksAtom)
      .filter((task) => task.environmentId === environmentId && task.projectId === projectId)
      .map((task) => [task.threadId, task] as const),
  );
  const launching = useAtomValue(launchingChatsAtom);
  const sending = useAtomValue(sendingWorkAtom);
  const {
    items: rows,
    nextCursor: next,
    acknowledged,
  } = projectWorkPage(
    environmentId,
    { projectId, query, ...(state === "all" ? {} : { state }), ...(cursor ? { cursor } : {}) },
    page,
    standings,
    arrangement,
    canWrite,
    [
      ...Array.from(
        pending.values(),
        ({ environmentId, projectId, threadId, title, createdAt }) => ({
          environmentId,
          projectId,
          threadId,
          title,
          createdAt,
          phase: "unsent" as const,
        }),
      ),
      ...launching.map(({ environmentId, projectId, threadId, title, createdAt }) => ({
        environmentId,
        projectId,
        threadId,
        title,
        createdAt,
        phase: "sending" as const,
      })),
      ...sending,
    ],
    receipts,
    selectEnvironmentQueryTimestamp(result),
  );
  if (acknowledged !== receipts) setReceipts(acknowledged);
  const showFamily = !cursor && !query && state === "all";

  return (
    <ScrollPage
      key={JSON.stringify([filterKey, cursors.length])}
      lazy
      paddingTop={12}
      paddingHorizontal={16}
      paddingBottom={24}
      gap={12}
    >
      {cursor ? (
        <GroupedRow
          title={m(msg("Previous page"))}
          icon="chevron.left"
          onPress={() => setCursors(cursors.slice(0, -1))}
        />
      ) : null}
      {!connected && <Note text={m(msg("Environment offline"))} />}
      {showFamily ? children : null}
      {rows.map((row) => {
        const task = row.creation === "unsent" ? pending.get(row.threadId) : undefined;
        if (task)
          return (
            <PendingTaskRow
              key={row.threadId}
              task={task}
              showDivider={false}
              machine={undefined}
              environmentLabel={null}
              projectIconFallbacks={undefined}
            />
          );
        if (row.creation === "sending")
          return (
            <GroupedRow
              key={row.threadId}
              title={row.title}
              subtitle={projectWorkStateLabel(row, m)}
              disabled
            />
          );
        return (
          <TaskCard key={row.threadId} environmentId={environmentId} project={title} row={row} />
        );
      })}
      {result._tag === "Failure" ? (
        <GroupedRow
          title={m(msg("Retry"))}
          subtitle={
            errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again."))
          }
          onPress={retry}
        />
      ) : result.waiting ? (
        <GroupedRow title={m(msg("Loading…"))} />
      ) : next ? (
        <GroupedRow
          title={m(msg("Next page"))}
          chevron
          onPress={() => setCursors([...cursors, next])}
        />
      ) : (page || !connected) && !rows.length && !(showFamily && children) ? (
        <GroupedRow
          title={
            cursor || query || state !== "all"
              ? m(msg("No results found."))
              : m(msg("No tasks in this project."))
          }
        />
      ) : null}
    </ScrollPage>
  );
}
