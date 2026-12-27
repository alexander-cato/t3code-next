import { useAtomValue } from "@effect/atom-react";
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
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useCanUseSplitInspector } from "../../navigation/splitView.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentPromptsAtom, orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { NeedsYou, Standing, TwoPanes, WorkEmpty, WorkPane } from "./ProjectWork.tsx";
import { WorkCard, WorkRow, type WorkRowContext } from "./ProjectWorkRows.tsx";
import { Note, useOpenWorkThread } from "./WorkDetails.tsx";

const NO_OVERVIEW = Atom.make(AsyncResult.initial<never>());

/**
 * Work across every project that has an orchestrator, in the project view's rows and words: what
 * needs the user first, then each project with what moves there.
 */
export function GlobalWork({
  environmentId,
  menu,
  onHistory,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly menu: ReadonlyArray<MenuItem>;
  readonly onHistory: () => void;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const wide = useCanUseSplitInspector();
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const arrangement = useAtomValue(orchestrators.arrangementAtom);
  const standings = useAtomValue(orchestrators.projectStandingsAtom);
  const prompts = useAtomValue(environmentPromptsAtom(environmentId, canWrite));
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId,
  );
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const shippedSince = startOfToday(useNowMinuteMs());
  const result = useAtomValue(
    connected && focused && foreground
      ? orchestrators.workOverview({ environmentId, input: { shippedSince } })
      : NO_OVERVIEW,
  );
  const data = AsyncResult.getOrElse(result, () => null);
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
  const title = (projectId: ProjectId | undefined) =>
    projects.find(({ id }) => id === projectId)?.title ?? "";
  const contextFor = (projectId: ProjectId | undefined, tagged = false): WorkRowContext => ({
    environmentId,
    project: title(projectId),
    leadThreadId: leads.find((lead) => lead.projectId === projectId)?.threadId,
    selectedThreadId: shown?.row.threadId ?? null,
    select: wide ? setSelected : undefined,
    tagged,
  });
  const nothing = work.answers.length === 0 && work.projects.length === 0;
  const quiet = work.quiet.flatMap((projectId) => title(projectId) || []).join(", ");
  const list = (
    <ScrollPage lazy paddingTop={12} paddingHorizontal={16} paddingBottom={24} gap={12}>
      {!connected && <Note text={m(msg("Environment offline"))} />}
      {nothing ? null : (
        <Standing
          key="standing"
          standing={workStanding(work.answerCount, work.shipped, m)}
          onShipped={onHistory}
        />
      )}
      <NeedsYou
        key="answers"
        view={work}
        context={contextFor(undefined, true)}
        contextFor={(answer) => contextFor(answer.tasks[0]?.projectId, true)}
      />
      {work.projects.map((project) => (
        <ProjectBlock
          key={project.projectId}
          project={project}
          context={contextFor(project.projectId)}
        />
      ))}
      {quiet && !nothing ? (
        <Note key="quiet" text={m(msg`Nothing moving in ${{ projects: quiet }}`)} />
      ) : null}
      {connected && !data && result._tag !== "Failure" && nothing ? (
        <Note key="loading" text={m(msg("Loading…"))} />
      ) : nothing ? (
        <WorkEmpty key="empty" />
      ) : null}
      {children}
    </ScrollPage>
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("All projects")), subtitle: m(msg("Work")) }}
        menu={{ title: m(msg("Work options")), items: menu }}
      />
      <TwoPanes wide={wide} list={list}>
        <WorkPane view={work} node={shown} context={contextFor(shown?.row.projectId)} />
      </TwoPanes>
    </View>
  );
}

function ProjectBlock({
  project,
  context,
}: {
  readonly project: GlobalWorkProject;
  readonly context: WorkRowContext;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const openThread = useOpenWorkThread();
  const [waitingOpen, setWaitingOpen] = useState(false);
  const { environmentId, leadThreadId } = context;
  const openLead = leadThreadId
    ? () =>
        openThread({
          environmentId,
          threadId: leadThreadId,
          title: m(msg("Orchestrator")),
          subtitle: context.project,
        })
    : undefined;
  const waiting = project.waitingDigest
    ? m(msg`${{ count: project.waitingCount }} waiting: ${{ reasons: project.waitingDigest }}`)
    : m(msg`${{ count: project.waitingCount }} waiting`);
  return (
    <WorkCard>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 44,
          paddingHorizontal: 16,
        }}
      >
        <Text
          fontSize={size("body")}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {context.project}
        </Text>
        {project.shipped ? (
          <Text fontSize={size("footnote")} color={theme.muted}>
            {m(msg`${{ count: project.shipped }} shipped today`)}
          </Text>
        ) : null}
        {openLead ? (
          <MenuOverlay
            accessibilityTitle={context.project}
            items={[]}
            onSelect={() => {}}
            onPress={openLead}
          />
        ) : null}
      </View>
      {project.moving.map((node) => (
        <WorkRow key={node.row.threadId} context={context} node={node} />
      ))}
      {project.waitingCount ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            minHeight: 44,
            paddingLeft: 48,
            paddingRight: 16,
          }}
        >
          <Text
            fontSize={size("footnote")}
            color={theme.muted}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {waiting}
          </Text>
          <Icon
            name={waitingOpen ? "chevron.down" : "chevron.right"}
            size={12}
            color={theme.chevron}
          />
          <MenuOverlay
            accessibilityTitle={waiting}
            items={[]}
            onSelect={() => {}}
            onPress={() => setWaitingOpen(!waitingOpen)}
          />
        </View>
      ) : null}
      {waitingOpen
        ? project.waiting.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} />
          ))
        : null}
      {project.more && openLead ? (
        <View layout={{ paddingLeft: 28 }}>
          <Button compact tone="text" label={m(msg("More in this project"))} onPress={openLead} />
        </View>
      ) : null}
    </WorkCard>
  );
}
