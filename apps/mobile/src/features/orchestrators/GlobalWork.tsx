import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  globalWork,
  globalWorkNodes,
  type GlobalWorkProject,
  initialWorkBrowse,
  overviewInput,
  startOfToday,
  toggleWorkProject,
  type WorkFilter,
  workStanding,
} from "@t3tools/client-runtime/project-work";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectTaskState } from "@t3tools/contracts/orchestrators";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { SearchField } from "../../components/ui/SearchField";
import { useAppActive } from "../../lib/appState";
import { useNowMinuteMs } from "../../lib/clock";
import { useProjects } from "../../state/entities";
import { environmentPromptsAtom, orchestratorEnvironment } from "../../state/orchestrators";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import {
  LIST_WIDTH,
  LoadError,
  NeedsYou,
  Pager,
  Standing,
  TWO_PANES,
  WorkEmpty,
  WorkPane,
} from "./ProjectTasksSheet";
import { WorkRow, type WorkRowContext } from "./ProjectWorkRows";
import { useFocusedFieldAnchor } from "./useFocusedFieldAnchor";

/**
 * Work across every project on the environment, in the project view's rows and words: what needs the
 * user first, then each project with what moves there.
 */
export function GlobalWork({
  environmentId,
  initialState,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly initialState?: ProjectTaskState | undefined;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const fieldAnchor = useFocusedFieldAnchor();
  const searchRef = useRef<TextInputInstance>(null);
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
  const [browse, setBrowse] = useState({
    ...initialWorkBrowse,
    filter: (initialState ?? "all") as WorkFilter,
  });
  const [expanded, setExpanded] = useState<ReadonlySet<ProjectId>>(() => new Set());
  const query = useDebouncedValue(browse.query.trim(), 180);
  const input = overviewInput({ ...browse, query }, shippedSince);
  const supported = arrangement.globalByEnvironmentId.get(environmentId)?.workOverview === true;
  const { data, error, refresh, isPending } = useEnvironmentQuery(
    connected && supported && focused && active
      ? orchestratorEnvironment.workOverview({ environmentId, input })
      : null,
  );
  const leads = arrangement.orchestrators.filter((lead) => lead.environmentId === environmentId);
  const work = globalWork(
    {
      environmentId,
      input,
      projectIds: projects.map(({ id }) => id),
      data: data ?? null,
      standings,
      arrangement,
      canWrite,
      prompts,
    },
    m,
  );
  const reset = (filter: WorkFilter, query = "") => {
    setBrowse({ filter, query, pages: [] });
    setSelected(null);
  };
  const nodes = globalWorkNodes(work, expanded);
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
  const nothing =
    work.answers.length === 0 &&
    work.projects.length === 0 &&
    !work.nextCursor &&
    !browse.pages.length;
  const filtered = query !== "" || browse.filter !== "all";
  const quiet = work.quiet.flatMap((projectId) => title(projectId) ?? []).join(", ");
  return (
    <View
      className="flex-1 flex-row"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <ScrollView
        {...fieldAnchor}
        automaticallyAdjustKeyboardInsets
        accessibilityLabel={gt`Work in all projects`}
        keyboardShouldPersistTaps="handled"
        style={wide ? { flexGrow: 0, width: LIST_WIDTH } : undefined}
        contentContainerClassName="gap-3 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
      >
        {!connected ? (
          <Text className="px-2 text-foreground-muted">{gt`Environment offline`}</Text>
        ) : null}
        {connected && !supported ? (
          <Text className="px-2 text-foreground-muted">
            {gt`This server only shows work available on this device. Update the server to see all work.`}
          </Text>
        ) : null}
        <View className="flex-row">
          <SearchField
            inputRef={searchRef}
            autoFocus={false}
            maxLength={256}
            accessibilityLabel={gt`Search tasks`}
            placeholder={gt`Search tasks`}
            clearAccessibilityLabel={gt`Clear search`}
            value={browse.query}
            onChangeText={(value) => reset(browse.filter, value)}
          />
        </View>
        <Standing
          standing={workStanding(
            work.answerCount,
            work.shipped,
            m,
            connected && work.complete && !error,
          )}
          filter={browse.filter}
          onFilter={reset}
        />
        {error ? <LoadError error={error} retry={refresh} /> : null}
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
            waitingOpen={expanded.has(project.projectId)}
            onToggle={() => setExpanded(toggleWorkProject(expanded, project.projectId))}
            context={contextFor(project.projectId)}
          />
        ))}
        <Pager
          page={{
            pages: browse.pages,
            next: work.nextCursor,
            isPending,
            setPages: (pages) => {
              setBrowse({ ...browse, pages });
              setSelected(null);
            },
          }}
        />
        {quiet && !nothing ? (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {gt`Nothing moving in ${{ projects: quiet }}`}
          </Text>
        ) : null}
        {!filtered && data && !error && !nothing ? (
          <ListSection>
            <ListActionRow
              icon="checkmark.circle"
              label={gt`Finished today`}
              onPress={() => reset("finished-today")}
            />
          </ListSection>
        ) : null}
        {connected && supported && !data && !error && nothing ? (
          <AppActivityIndicator />
        ) : nothing && data && !error ? (
          filtered ? (
            <Text className="px-2 text-sm text-foreground-muted">{gt`No results found.`}</Text>
          ) : (
            <WorkEmpty />
          )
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
  waitingOpen,
  onToggle,
  context,
}: {
  readonly project: GlobalWorkProject;
  readonly waitingOpen: boolean;
  readonly onToggle: () => void;
  readonly title: string;
  readonly context: WorkRowContext;
}) {
  const gt = useGT();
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
            onPress={onToggle}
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
      {project.finished.map((node) => (
        <WorkRow key={node.row.threadId} context={context} node={node} />
      ))}
    </View>
  );
}
