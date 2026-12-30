import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  globalWork,
  globalWorkNodes,
  type GlobalWorkProject,
  initialWorkBrowse,
  overviewInput,
  startOfToday,
  toggleWorkProject,
  type WorkBrowse,
  type WorkFilter,
  workStanding,
} from "@t3tools/client-runtime/project-work";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentPromptsAtom, orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar, useSearchField } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  LoadError,
  NeedsYou,
  Pager,
  Standing,
  TwoPanes,
  useTwoPanes,
  WorkEmpty,
  WorkPane,
} from "./ProjectWork.tsx";
import { WorkCard, WorkRow, type WorkRowContext } from "./ProjectWorkRows.tsx";
import { description, Note, useOpenWorkThread } from "./WorkDetails.tsx";
import { useWorkBack } from "./useWorkBack.ts";

const NO_OVERVIEW = Atom.make(AsyncResult.initial<never>());

/**
 * Work across every project on the environment, in the project view's rows and words: what needs the
 * user first, then each project with what moves there.
 */
export function GlobalWork({
  environmentId,
  menu,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly menu: ReadonlyArray<MenuItem>;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const wide = useTwoPanes();
  const bottomPadding = useListBottomPadding(24);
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
  const [browse, setBrowse] = useState<WorkBrowse>(initialWorkBrowse);
  const [expanded, setExpanded] = useState<ReadonlySet<ProjectId>>(() => new Set());
  const field = useSearchField();
  const input = overviewInput(browse, shippedSince);
  const supported = arrangement.globalByEnvironmentId.get(environmentId)?.workOverview === true;
  const request =
    connected && supported && focused && foreground
      ? orchestrators.workOverview({ environmentId, input })
      : NO_OVERVIEW;
  const result = useAtomValue(request);
  const retry = useAtomRefresh(request);
  const data = AsyncResult.getOrElse(result, () => null);
  const error =
    result._tag === "Failure"
      ? (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")))
      : null;
  const leads = arrangement.orchestrators.filter((lead) => lead.environmentId === environmentId);
  const work = globalWork(
    {
      environmentId,
      input,
      projectIds: projects.map(({ id }) => id),
      data,
      standings,
      arrangement,
      canWrite,
      prompts,
    },
    m,
  );
  const show = (filter: WorkFilter) => {
    setBrowse({ ...initialWorkBrowse, filter });
    setSelected(null);
    field.setText("");
  };
  useWorkBack(browse.filter !== "all", () => show("all"));
  const nodes = globalWorkNodes(work, expanded);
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
  const nothing =
    work.answers.length === 0 &&
    work.projects.length === 0 &&
    !work.nextCursor &&
    !browse.pages.length;
  const filtered = browse.query !== "" || browse.filter !== "all";
  const quiet = work.quiet.flatMap((projectId) => title(projectId) || []).join(", ");
  const list = (
    <ScrollPage lazy paddingTop={12} paddingHorizontal={16} paddingBottom={bottomPadding} gap={12}>
      {!connected && <Note text={m(msg("Environment offline"))} />}
      {connected && !supported ? (
        <Note
          key="unsupported"
          text={m(
            msg(
              "This server only shows work available on this device. Update the server to see all work.",
            ),
          )}
        />
      ) : null}
      <Standing
        key="standing"
        standing={workStanding(
          work.answerCount,
          work.shipped,
          m,
          connected && work.complete && !error,
        )}
        filter={browse.filter}
        onFilter={show}
      />
      {error ? <LoadError key="error" error={error} retry={retry} /> : null}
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
          waitingOpen={expanded.has(project.projectId)}
          onToggle={() => setExpanded(toggleWorkProject(expanded, project.projectId))}
          context={contextFor(project.projectId)}
        />
      ))}
      {work.nextCursor || browse.pages.length ? (
        <Pager
          key="pager"
          page={{
            pages: browse.pages,
            next: work.nextCursor,
            waiting: result.waiting,
            setPages: (pages) => {
              setBrowse({ ...browse, pages });
              setSelected(null);
            },
          }}
        />
      ) : null}
      {quiet && !nothing ? (
        <Note key="quiet" text={m(msg`Nothing moving in ${{ projects: quiet }}`)} />
      ) : null}
      {connected && supported && !data && !error && nothing ? (
        <Note key="loading" text={m(msg("Loading…"))} />
      ) : nothing && data && !error ? (
        filtered ? (
          <Note key="empty" text={m(msg("No results found."))} />
        ) : (
          <WorkEmpty key="empty" />
        )
      ) : null}
      {!filtered && data && !error ? (
        <GroupedRow
          key="finished"
          title={m(msg("Finished today"))}
          icon="checkmark.circle"
          chevron
          onPress={() => show("finished-today")}
        />
      ) : null}
      {children}
    </ScrollPage>
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("All projects")), subtitle: m(msg("Work")) }}
        search={{
          placeholder: m(msg("Search tasks")),
          debounceMs: 180,
          field,
          onChange: (text) => {
            const query = text.trim().slice(0, 256);
            if (query === browse.query) return;
            setBrowse({ ...initialWorkBrowse, filter: browse.filter, query });
            setSelected(null);
          },
        }}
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
  waitingOpen,
  onToggle,
  context,
}: {
  readonly project: GlobalWorkProject;
  readonly waitingOpen: boolean;
  readonly onToggle: () => void;
  readonly context: WorkRowContext;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const openThread = useOpenWorkThread();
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
          iosRenderer="core-text"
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
            iosRenderer="core-text"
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
            accessibilityTitle={description(
              waiting,
              waitingOpen ? m(msg("Expanded")) : m(msg("Collapsed")),
            )}
            items={[]}
            onSelect={() => {}}
            onPress={onToggle}
          />
        </View>
      ) : null}
      {waitingOpen
        ? project.waiting.map((node) => (
            <WorkRow key={node.row.threadId} context={context} node={node} />
          ))
        : null}
      {project.finished.map((node) => (
        <WorkRow key={node.row.threadId} context={context} node={node} />
      ))}
    </WorkCard>
  );
}
