import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  PROJECT_TASK_STATES,
  projectTaskStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type ProjectTaskCursor,
  type ProjectTaskState,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { filterGroup, filterMenu, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TaskCard } from "./OrchestratorsScreen.tsx";

const NO_PAGE = Atom.make(AsyncResult.initial<never>());

export function ProjectTasksScreen() {
  const m = useMessages();
  const theme = useTheme();
  const ref = useRoute().params as DetailRoutes["ProjectTasks"];
  const { environmentId, projectId } = ref;
  const project = useAtomValue(environmentProjects.projectAtom(ref));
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
  const title = project?.title ?? m(msg("Project tasks"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: title,
          subtitle: state === "all" ? m(msg("Project tasks")) : projectTaskStateLabel(state, m),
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
      {canRead && supported && connected ? (
        <TaskPages
          key={JSON.stringify([environmentId, projectId, state, query])}
          projectRef={ref}
          title={title}
          state={state}
          query={query}
        />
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
  projectRef: { environmentId, projectId },
  state,
  title,
  query,
}: {
  readonly projectRef: ScopedProjectRef;
  readonly state: ProjectTaskState | "all";
  readonly query: string;
  readonly title: string;
}) {
  const m = useMessages();
  const [cursors, setCursors] = useState<readonly ProjectTaskCursor[]>([]);
  const cursor = cursors.at(-1);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const request =
    focused && foreground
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
  const next = page?.nextCursor;
  return (
    <ScrollPage
      key={cursors.length}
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
      {page?.items.map((row) => (
        <TaskCard key={row.threadId} environmentId={environmentId} project={title} row={row} />
      ))}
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
      ) : page && !page.items.length ? (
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
