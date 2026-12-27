import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { projectWorkPage } from "@t3tools/client-runtime/orchestrator-presentation";
import {
  globalWork,
  type GlobalWorkProject,
  startOfToday,
  type WorkNode,
  workStanding,
} from "@t3tools/client-runtime/project-work";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive } from "../../lib/appState";
import { useNowMinuteMs } from "../../lib/clock";
import { useProjects } from "../../state/entities";
import { environmentPromptsAtom, orchestratorEnvironment } from "../../state/orchestrators";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import {
  LIST_WIDTH,
  NeedsYou,
  Standing,
  TWO_PANES,
  WorkEmpty,
  WorkPane,
} from "./ProjectTasksSheet";
import { WorkRow, type WorkRowContext } from "./ProjectWorkRows";

/**
 * Work across every project that has an orchestrator, in the project view's rows and words: what
 * needs the user first, then each project with what moves there.
 */
export function GlobalWork({
  environmentId,
  onHistory,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly onHistory: () => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const active = useAppActive();
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const arrangement = useAtomValue(orchestratorEnvironment.arrangementAtom);
  const standings = useAtomValue(orchestratorEnvironment.projectStandingsAtom);
  const prompts = useAtomValue(environmentPromptsAtom(environmentId, canWrite));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const push = useOpenThread();
  const [width, setWidth] = useState(0);
  const wide = width >= TWO_PANES;
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const shippedSince = startOfToday(useNowMinuteMs());
  const { data, error } = useEnvironmentQuery(
    connected && focused && active
      ? orchestratorEnvironment.workOverview({ environmentId, input: { shippedSince } })
      : null,
  );
  const leads = arrangement.orchestrators.filter((lead) => lead.environmentId === environmentId);
  const sent = new Map(data?.projects.map((project) => [project.projectId, project]));
  // Without the overview, as on an older server, each project still lists what this device knows.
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
  const flat = (nodes: ReadonlyArray<WorkNode>): WorkNode[] =>
    nodes.flatMap((node) => [node, ...flat(node.kids)]);
  const nodes = flat([
    ...work.answers.flatMap((answer) => answer.nodes),
    ...work.projects.flatMap((project) => [...project.moving, ...project.waiting]),
  ]);
  const shown = wide
    ? (nodes.find((node) => node.row.threadId === selected) ?? nodes[0] ?? null)
    : null;
  const title = (projectId: ProjectId) => projects.find(({ id }) => id === projectId)?.title;
  const open = (ref: ScopedThreadRef) => push(ref);
  const contextFor = (projectId: ProjectId | undefined, tagged = false): WorkRowContext => ({
    environmentId,
    connected,
    leadThreadId: leads.find((lead) => lead.projectId === projectId)?.threadId,
    selectedThreadId: shown?.row.threadId ?? null,
    onOpen: open,
    select: wide ? setSelected : undefined,
    projectTitle: tagged ? (row) => title(row.projectId) : undefined,
  });
  const nothing = work.answers.length === 0 && work.projects.length === 0;
  const quiet = work.quiet.flatMap((projectId) => title(projectId) ?? []).join(", ");
  return (
    <View
      className="flex-1 flex-row"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <ScrollView
        accessibilityLabel={gt`Work in all projects`}
        keyboardShouldPersistTaps="handled"
        style={wide ? { flexGrow: 0, width: LIST_WIDTH } : undefined}
        contentContainerClassName="gap-3 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
      >
        {!connected ? (
          <Text className="px-2 text-foreground-muted">{gt`Environment offline`}</Text>
        ) : null}
        {nothing ? null : (
          <Standing
            standing={workStanding(work.answerCount, work.shipped, m)}
            onShipped={onHistory}
          />
        )}
        <NeedsYou
          view={work}
          context={contextFor(undefined, true)}
          contextFor={(answer) => contextFor(answer.tasks[0]?.projectId, true)}
        />
        {work.projects.map((project) => (
          <ProjectBlock
            key={project.projectId}
            project={project}
            title={title(project.projectId) ?? project.projectId}
            context={contextFor(project.projectId)}
          />
        ))}
        {quiet && !nothing ? (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {gt`Nothing moving in ${{ projects: quiet }}`}
          </Text>
        ) : null}
        {connected && !data && !error && nothing ? (
          <AppActivityIndicator />
        ) : nothing ? (
          <WorkEmpty />
        ) : null}
        {children}
      </ScrollView>
      {wide ? (
        <WorkPane view={work} node={shown} context={contextFor(shown?.row.projectId)} />
      ) : null}
    </View>
  );
}

function ProjectBlock({
  project,
  title,
  context,
}: {
  readonly project: GlobalWorkProject;
  readonly title: string;
  readonly context: WorkRowContext;
}) {
  const gt = useGT();
  const [waitingOpen, setWaitingOpen] = useState(false);
  const { environmentId, leadThreadId } = context;
  const openLead = leadThreadId
    ? () => context.onOpen({ environmentId, threadId: leadThreadId }, leadThreadId)
    : undefined;
  return (
    <View className="overflow-hidden rounded-2xl bg-grouped-card pb-1">
      <Pressable
        accessibilityRole={openLead ? "link" : "header"}
        disabled={!openLead}
        className="min-h-11 flex-row items-center gap-2 px-4 active:opacity-60"
        onPress={openLead}
      >
        <Text className="min-w-0 shrink font-t3-bold text-foreground" numberOfLines={1}>
          {title}
        </Text>
        {project.shipped ? (
          <Text textRole="footnote" className="ms-auto text-foreground-muted">
            {gt`${{ count: project.shipped }} shipped today`}
          </Text>
        ) : null}
      </Pressable>
      {project.moving.map((node) => (
        <WorkRow key={node.row.threadId} context={context} node={node} />
      ))}
      {project.waitingCount ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: waitingOpen }}
            className="min-h-11 flex-row items-center gap-1.5 pe-4 ps-12 active:opacity-60"
            onPress={() => setWaitingOpen(!waitingOpen)}
          >
            <Text
              textRole="footnote"
              className="min-w-0 shrink text-foreground-muted"
              numberOfLines={1}
            >
              {project.waitingDigest
                ? gt`${{ count: project.waitingCount }} waiting: ${{ reasons: project.waitingDigest }}`
                : gt`${{ count: project.waitingCount }} waiting`}
            </Text>
            <SymbolView
              name={waitingOpen ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-icon-muted"
            />
          </Pressable>
          {waitingOpen
            ? project.waiting.map((node) => (
                <WorkRow key={node.row.threadId} context={context} node={node} />
              ))
            : null}
        </>
      ) : null}
      {project.more && openLead ? (
        <Pressable
          accessibilityRole="link"
          className="min-h-11 justify-center pe-4 ps-12 active:opacity-60"
          onPress={openLead}
        >
          <Text textRole="footnote" className="font-t3-medium text-primary-text">
            {gt`More in this project`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
