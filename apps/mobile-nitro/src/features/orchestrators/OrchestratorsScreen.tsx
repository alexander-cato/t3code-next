import { ThreadApproval } from "../thread/ChildThreadApprovals.tsx";
import { QuestionAnswer } from "../thread/NextActions.tsx";
import { ThreadAgentFamily } from "../thread/ThreadAgentsScreen.tsx";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  matchesOrchestratorWork,
  chatNeedsYouRequestCount,
  orchestratorInbox,
  ORCHESTRATOR_WORK_LABELS,
  ORCHESTRATOR_WORK_SECTIONS,
  orchestratorDeliveryLabel,
  orchestratorQueue,
  launchState,
  orchestratorRequestRowCopy,
  taskStageCompactLabel,
  orchestratorWorkLabel,
  projectTaskStateLabel,
  projectRowStatus,
  projectStandingKey,
  type OrchestratorWorkItem,
  uniqueOrchestratorHistory,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sharedWindowApps } from "@t3tools/client-runtime/state/computer-use";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isGlobalOrchestratorThreadId,
  ORCHESTRATOR_MAX_AGENT_LIMIT,
  type OrchestratorHistoryItem,
} from "@t3tools/contracts/orchestrators";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
import { computerUseEnvironment } from "../../state/computerUse.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { openThreadPullRequest } from "../thread/git/threadGit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  CancelLaunch,
  Delivery,
  description,
  Note,
  useOpenWorkThread,
  useUnarchiveTask,
  WorkDependencies,
} from "./WorkDetails.tsx";
import { GlobalWork } from "./GlobalWork.tsx";
import { ProjectWork } from "./ProjectWork.tsx";
import { useWorkBack } from "./useWorkBack.ts";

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
  const bottomPadding = useListBottomPadding(24);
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
    <ScrollPage paddingTop={16} paddingHorizontal={16} paddingBottom={bottomPadding} gap={20}>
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
  const share = useAtomValue(computerUseEnvironment.environmentShare(environmentId));
  const sharing = (threadId: ThreadId | undefined) =>
    share !== null && share.threadId === threadId
      ? m(msg`Sharing ${{ app: sharedWindowApps(share.windows) }}`)
      : null;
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
          subtitle={description(
            sharing(global?.threadId),
            total ? inbox(total) : m(msg("All projects")),
          )}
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
                {...(sharing(leads.get(project.id)) !== null || requests.has(project.id)
                  ? {
                      subtitle: description(
                        sharing(leads.get(project.id)),
                        requests.has(project.id) ? inbox(requests.get(project.id)!) : null,
                      ),
                    }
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

export function ThreadAgentsScreen(props?: { readonly inspector?: ScopedThreadRef }) {
  const route = useRoute().params as DetailRoutes["ThreadAgents"];
  const thread = props?.inspector ?? route;
  const m = useMessages();
  const read = useEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope);
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(thread));
  const projectId = useTasksProjectId(thread, shell?.projectId ?? null);
  if (!read)
    return (
      <ScrollPage paddingTop={12}>
        <Note text={m(msg("Not available on this environment"))} />
      </ScrollPage>
    );
  if (!projectId) return <ThreadAgentFamily inspector={props?.inspector} />;
  return (
    <ProjectWork
      projectRef={{ environmentId: thread.environmentId, projectId }}
      column={props?.inspector !== undefined}
    >
      <ThreadAgentFamily key={threadKey(thread)} inspector={props?.inspector} embedded />
    </ProjectWork>
  );
}

function Work({ thread }: { readonly thread: ScopedThreadRef }) {
  const m = useMessages();
  const bottomPadding = useListBottomPadding(24);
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
  const openThread = useOpenWorkThread();
  const queue = orchestratorQueue(thread, arrangement, work);
  const supported = arrangement.globalByEnvironmentId.has(environmentId);
  const [section, setSection] = useState<OrchestratorWorkItem["section"]>(() =>
    supported
      ? "progress"
      : (ORCHESTRATOR_WORK_SECTIONS.find(
          (key) =>
            work.some((item) => item.section === key) || (key === "progress" && queue.length > 0),
        ) ?? "inbox"),
  );
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const canSetLimit = useAtomValue(orchestrators.setAgentLimit.permissionAtom(environmentId));
  const [search, setSearch] = useState("");
  const query = section === "history" ? search.trim().slice(0, 256) : "";
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  useWorkBack(supported && section === "history", () => {
    setSearch("");
    setSection("progress");
  });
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
      <ScrollPage paddingTop={12}>
        <Note text={m(msg("This orchestrator is not available. It may be archived or offline."))} />
      </ScrollPage>
    );
  const show = (next: OrchestratorWorkItem["section"]) => {
    setSearch("");
    setSection(next);
  };
  const agentLimit = global ? undefined : lead.agentLimit;
  const changeLimit = async (next: number) => {
    const result = await runAtomCommand(appAtomRegistry, orchestrators.setAgentLimit, {
      environmentId,
      input: { orchestratorThreadId: threadId, agentLimit: next },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    void showAlert(
      m(msg("Could not change how many agents work at once")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  };
  const activity: MenuItem = {
    id: "activity",
    title: m(msg("Show background activity")),
    icon: "eye",
    selected: showActivity,
    onPress: () => setShowActivity(!showActivity),
  };
  const menu: ReadonlyArray<MenuItem> = [
    section === "history"
      ? { id: "work", title: m(msg("Work")), icon: "chevron.left", onPress: () => show("progress") }
      : {
          id: "history",
          title: m(msg("Finished work and history")),
          icon: "clock",
          onPress: () => show("history"),
        },
    {
      id: "files",
      title: m(msg({ context: "files an orchestrator shares with its agents" })`Shared files`),
      icon: "folder",
      onPress: () => navigation.push("SharedFiles", thread),
    },
    ...(agentLimit === undefined
      ? []
      : [
          {
            id: "more",
            title: m(msg("More agents at once")),
            subtitle: m(msg`Agents at once: ${{ count: agentLimit }}`),
            icon: "plus",
            disabled: !connected || !canSetLimit || agentLimit >= ORCHESTRATOR_MAX_AGENT_LIMIT,
            onPress: () => void changeLimit(agentLimit + 1),
          },
          {
            id: "fewer",
            title: m(msg("Fewer agents at once")),
            icon: "minus",
            disabled: !connected || !canSetLimit || agentLimit <= 1,
            onPress: () => void changeLimit(agentLimit - 1),
          },
        ]),
    activity,
  ];
  // An older server has no project tasks, so its work stays in the sections it reports.
  const tabs = supported ? (
    <GroupedRow title={m(msg("Work"))} icon="chevron.left" onPress={() => show("progress")} />
  ) : (
    <SegmentedControl
      options={ORCHESTRATOR_WORK_SECTIONS.map((key) => ({
        value: key,
        label: m(ORCHESTRATOR_WORK_LABELS[key]),
      }))}
      selected={section}
      onSelect={show}
      compact
    />
  );
  if (supported && section !== "history")
    return global ? (
      <GlobalWork environmentId={environmentId} menu={menu}>
        <ThreadAgentFamily inspector={thread} embedded />
      </GlobalWork>
    ) : (
      <ProjectWork projectRef={lead} menu={menu}>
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
        menu={{ title: m(msg("Work options")), items: supported ? menu : [activity] }}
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
        <ScrollPage
          lazy
          paddingTop={12}
          paddingHorizontal={16}
          paddingBottom={bottomPadding}
          gap={12}
        >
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
            {request.approvals.map(
              (approval) =>
                approval.accessRequest && (
                  <View
                    key={approval.requestId}
                    layout={{ paddingLeft: 12, paddingRight: 12, paddingBottom: 8 }}
                  >
                    <ThreadApproval
                      heading={false}
                      entry={{
                        thread: { environmentId, threadId: source.id },
                        title: source.title,
                        approval,
                      }}
                    />
                  </View>
                ),
            )}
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

function History(props: {
  readonly thread: ScopedThreadRef;
  readonly query: string;
  readonly titles: ReadonlyMap<ProjectId, string>;
  readonly work: readonly OrchestratorWorkItem[];
  readonly matches: readonly OrchestratorWorkItem[];
  readonly tabs: ReactNode;
}) {
  const { environmentId, threadId: orchestratorThreadId } = props.thread;
  const bottomPadding = useListBottomPadding(24);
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
    <ScrollPage paddingTop={12} paddingHorizontal={16} paddingBottom={bottomPadding} gap={12}>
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

function TaskCard({
  row,
  environmentId,
  project,
}: {
  readonly row: OrchestratorHistoryItem;
  readonly environmentId: EnvironmentId;
  readonly project: string;
}) {
  const openThread = useOpenWorkThread();
  const m = useMessages();
  const now = useNowMinuteMs();
  const unarchive = useUnarchiveTask(environmentId);
  const { threadId, title } = row;
  const open = () => openThread({ environmentId, threadId, title, subtitle: project });
  return (
    <GroupedSection>
      <GroupedRow
        title={title}
        subtitle={description(
          row.archived ? m(msg("Archived")) : null,
          project,
          formatCompactRelativeTime(row.updatedAt, m, now),
        )}
        disabled={row.archived === true && !unarchive}
        chevron
        onPress={() => (row.archived ? void unarchive?.(row, open) : open())}
      />
      {row.task ? <Delivery task={row.task} label={orchestratorDeliveryLabel(row, m)} /> : null}
    </GroupedSection>
  );
}
