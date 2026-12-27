import type { OpenThread } from "../home/HostPressurePill";
import { useThreadSharedApp } from "../../state/computerUse";
import { ThreadSharedWindowIcon } from "../threads/ThreadSharedWindowIcon";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  PROJECT_SHELF_LABELS,
  projectWaitingExactLabel,
  projectWaitingLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestratorEnvironment, useCanReadProjectTasks } from "../../state/orchestrators";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";
import { useThreadListRowAppearance } from "../threads/thread-list-items";
import {
  selectedThreadRowColors,
  THREAD_LIST_ROW_CONTENT_CLASS_NAME,
} from "../threads/thread-list-row-appearance";
import type {
  OrchestratorListItem,
  OrchestratorsHeaderListItem,
  OrchestratorSectionListItem,
} from "./orchestratorSectionItems";
import { ORCHESTRATOR_SYMBOL, PROJECT_CHAT_STATE_COPY } from "./projectStatus";
import { useOpenOrchestrator } from "./useOrchestratorActions";
import {
  showAllOrchestratorsAtom,
  useSetOrchestratorExpanded,
  useToggleOrchestratorsCollapsed,
} from "./useOrchestratorList";

type Pane = "screen" | "sidebar";

interface OrchestratorRowActions {
  readonly onOpenThread: OpenThread;
  readonly onArchive: (thread: EnvironmentThreadShell) => void;
  readonly onDelete: (thread: EnvironmentThreadShell) => void;
}

/** One row of the Orchestrators section that both thread lists open with. */
export function OrchestratorSectionRow(
  props: OrchestratorRowActions & {
    readonly item: OrchestratorSectionListItem;
    readonly pane: Pane;
    readonly selectedThreadKey: string | null;
  },
) {
  const { item, pane } = props;
  switch (item.type) {
    case "list-orchestrators":
      return <OrchestratorsHeader item={item} pane={pane} />;
    case "list-orchestrator":
      return (
        <OrchestratorRow
          {...props}
          item={item}
          selected={
            item.threadId !== null &&
            scopedThreadKey(item.project.environmentId, item.threadId) === props.selectedThreadKey
          }
        />
      );
    case "list-orchestrators-more":
      return <ShowMoreRow hiddenCount={item.hiddenCount} pane={pane} />;
    case "list-threads-header":
      return <ThreadsHeader pane={pane} />;
  }
}

function SectionLabel(props: { readonly pane: Pane; readonly label: string }) {
  const sidebar = props.pane === "sidebar";
  return (
    <>
      <Text
        className={cn(
          "text-xs font-t3-medium",
          sidebar ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {props.label}
      </Text>
      <View className={cn("h-px flex-1", sidebar ? "bg-drawer-border" : "bg-border")} />
    </>
  );
}

function ThreadsHeader({ pane }: { readonly pane: Pane }) {
  const gt = useGT();
  return (
    <View
      className={cn(
        "mt-4 mb-1.5 flex-row items-center gap-2.5",
        pane === "sidebar" ? "px-3" : "px-5",
      )}
    >
      <SectionLabel
        pane={pane}
        label={gt({ context: "thread list section below the orchestrators" })`Threads`}
      />
    </View>
  );
}

function OrchestratorsHeader(props: {
  readonly item: OrchestratorsHeaderListItem;
  readonly pane: Pane;
}) {
  const m = useMessages();
  const toggle = useToggleOrchestratorsCollapsed();
  const { collapsed, shelf, count } = props.item;
  const sidebar = props.pane === "sidebar";
  const label = m(PROJECT_SHELF_LABELS[shelf]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: String(count) }}
      accessibilityState={{ expanded: !collapsed }}
      className={cn(
        "min-h-[44px] flex-row items-center gap-2.5 active:opacity-60",
        sidebar ? "px-3" : "px-5",
      )}
      onPress={() => toggle(shelf)}
    >
      <SectionLabel pane={props.pane} label={label} />
      {!collapsed ? null : (
        <Text className="text-xs font-t3-medium text-foreground-muted">{count}</Text>
      )}
      <SymbolView
        name="chevron.down"
        size={10}
        type="monochrome"
        tintColorClassName={sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"}
        style={{ transform: [{ rotate: collapsed ? "0deg" : "180deg" }] }}
      />
    </Pressable>
  );
}

function ShowMoreRow(props: { readonly hiddenCount: number; readonly pane: Pane }) {
  const gt = useGT();
  const setShowsAll = useAtomSet(showAllOrchestratorsAtom);
  const more = props.hiddenCount > 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={gt`Changes how many projects are listed`}
      className={cn(
        "min-h-11 justify-center active:opacity-60",
        props.pane === "sidebar" ? "px-3" : "px-5",
      )}
      onPress={() => setShowsAll(more)}
    >
      <Text
        className={cn(
          "text-sm",
          props.pane === "sidebar" ? "text-drawer-foreground-muted" : "text-foreground-muted",
        )}
      >
        {more
          ? gt({
              context: "lists the remaining projects",
            })`Show ${{ count: props.hiddenCount }} more`
          : gt({ context: "lists fewer projects" })`Show less`}
      </Text>
    </Pressable>
  );
}

function OrchestratorRow(
  props: OrchestratorRowActions & {
    readonly item: OrchestratorListItem;
    readonly pane: Pane;
    readonly selected: boolean;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const openOrchestrator = useOpenOrchestrator();
  const setExpanded = useSetOrchestratorExpanded();
  const { item, selected } = props;
  const { project, threadId } = item;
  const { environmentId } = project;
  const title = item.global ? gt`Global orchestrator` : project.title;
  const projectRef = { environmentId, projectId: project.id };
  const sharedApp = useThreadSharedApp(environmentId, threadId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOpen = useAtomValue(orchestratorEnvironment.open.permissionAtom(environmentId));
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const tasks = useCanReadProjectTasks(environmentId) && !item.global;
  const openTasks = () =>
    threadId
      ? navigation.navigate("ThreadOrchestrator", { environmentId, threadId })
      : navigation.navigate("ProjectTasks", projectRef);
  const tasksOnly = tasks && threadId === null && !canOpen;
  const disabled = threadId === null && ((!canOpen && !tasks) || !connected);
  const environmentLabel = useAtomValue(savedConnectionsByIdAtom, (connections) =>
    item.showsEnvironment ? (connections[environmentId]?.environmentLabel ?? null) : null,
  );
  const sidebar = props.pane === "sidebar";
  const appearance = useThreadListRowAppearance(sidebar, selected);
  const mutedClassName = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : appearance.tertiaryForegroundClassName;
  const copy =
    item.state === null || item.state === "waiting" ? null : PROJECT_CHAT_STATE_COPY[item.state];
  const wait =
    item.state === "waiting" && item.wait !== null
      ? ({ kind: "waiting", count: item.count, wait: item.wait } as const)
      : null;
  // A phone row has room for a later wake's time, so touch users see it without a tooltip.
  const status =
    wait === null ? copy && m(copy.count(item.count)) : projectWaitingLabel(wait, m, "dated");
  const exactWait = wait === null ? null : projectWaitingExactLabel(wait, m);
  const statusClassName =
    copy === null
      ? mutedClassName
      : cn("font-t3-bold", selected ? selectedThreadRowColors.foregroundClassName : copy.className);
  const toggle = () => setExpanded(projectRef, !item.expanded);
  const toggleLabel = item.expanded ? gt`Hide agents` : gt`Show agents`;
  const openThread = props.onOpenThread;
  const working = item.global ? undefined : item.threads;
  const first = working?.[0];
  const label = (
    <Text
      className={cn(
        "text-xs tabular-nums",
        !selected && item.state === "needs-you" && "rounded-full bg-warning px-1.5",
        statusClassName,
      )}
    >
      {status}
    </Text>
  );
  const statusControl =
    working && first && status ? (
      working.length === 1 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${status}, ${first.title}`}
          className="-my-3 min-h-12 min-w-12 justify-center"
          onLongPress={() => undefined}
          onPress={() => openThread({ environmentId: first.environmentId, threadId: first.id })}
        >
          {label}
        </Pressable>
      ) : (
        <Pressable
          accessible={false}
          focusable={false}
          className="-my-3"
          onLongPress={() => undefined}
        >
          <Menu
            accessibilityLabel={`${status}, ${gt`Select a thread`}`}
            actions={working.map(({ id, title }) => ({ id, title }))}
            onPressAction={({ nativeEvent }) => {
              const target = appAtomRegistry.get(
                environmentThreadShells.threadShellAtom({
                  environmentId,
                  threadId: ThreadId.make(nativeEvent.event),
                }),
              );
              if (target) openThread({ environmentId: target.environmentId, threadId: target.id });
            }}
          >
            <View className="min-h-12 min-w-12 justify-center">{label}</View>
          </Menu>
        </Pressable>
      )
    ) : (
      label
    );
  const content = (
    <View className="min-h-6 flex-row items-center gap-2.5">
      {item.global ? (
        <SymbolView
          name={ORCHESTRATOR_SYMBOL}
          size={20}
          tintColorClassName={
            selected
              ? selectedThreadRowColors.mutedIconTintClassName
              : appearance.mutedIconTintClassName
          }
        />
      ) : (
        <ProjectFavicon
          environmentId={environmentId}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
        />
      )}
      <View className="min-w-0 flex-1">
        <View className="min-w-0 flex-row items-baseline gap-1.5">
          <Text
            numberOfLines={1}
            className={cn(
              "min-w-0 shrink text-base font-t3-medium",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : appearance.foregroundClassName,
            )}
          >
            {title}
          </Text>
          {environmentLabel === null ? null : (
            <Text numberOfLines={1} className={cn("min-w-0 shrink text-xs", mutedClassName)}>
              {environmentLabel}
            </Text>
          )}
        </View>
      </View>
      {sharedApp === null ? null : (
        <ThreadSharedWindowIcon
          tintColorClassName={
            selected
              ? selectedThreadRowColors.mutedIconTintClassName
              : appearance.mutedIconTintClassName
          }
        />
      )}
      {status !== null ? (
        statusControl
      ) : item.lastActiveAt !== null ? (
        <Text className={cn("text-xs tabular-nums", mutedClassName)}>
          <RelativeTime timestamp={item.lastActiveAt} />
        </Text>
      ) : null}
      {item.hasAgents ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          className="-my-3 -mr-3 p-3.5 active:opacity-60"
          onPress={toggle}
          // Handle long-press so opening the iOS row menu cannot also toggle the agents on release.
          onLongPress={() => undefined}
        >
          <SymbolView
            name="chevron.down"
            size={12}
            type="monochrome"
            tintColorClassName={
              selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : appearance.mutedIconTintClassName
            }
            style={{ transform: [{ rotate: item.expanded ? "180deg" : "0deg" }] }}
          />
        </Pressable>
      ) : null}
    </View>
  );
  const accessibilityLabel = [
    title,
    environmentLabel,
    sharedApp === null ? null : gt`Sharing ${{ app: sharedApp }}`,
    exactWait ?? status,
  ]
    .filter(Boolean)
    .join(", ");
  const row = (
    <RowPressable
      // A recycled cell must not keep another row's press state.
      key={item.key}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={
        tasksOnly ? gt`Work` : item.global ? gt`All projects` : gt`Opens the project's orchestrator`
      }
      accessibilityState={{
        selected,
        disabled,
        ...(item.hasAgents ? { expanded: item.expanded } : {}),
      }}
      disabled={disabled}
      accessibilityActions={[
        ...(working ?? []).map(({ id, title }) => ({ name: `working:${id}`, label: title })),
        ...(item.hasAgents ? [{ name: "toggleAgents", label: toggleLabel }] : []),
        ...(tasks && !tasksOnly ? [{ name: "projectTasks", label: gt`Work` }] : []),
      ]}
      onAccessibilityAction={(event) => {
        const target = working?.find(({ id }) => event.nativeEvent.actionName === `working:${id}`);
        if (target) openThread({ environmentId: target.environmentId, threadId: target.id });
        if (event.nativeEvent.actionName === "toggleAgents") toggle();
        if (event.nativeEvent.actionName === "projectTasks" && tasks) openTasks();
      }}
      className={cn(appearance.className, disabled && "opacity-45")}
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      style={[
        appearance.cardStyle,
        { minHeight: working?.length ? 48 : 44, justifyContent: "center" },
      ]}
      onPress={() =>
        tasksOnly ? openTasks() : void openOrchestrator(projectRef, threadId, item.global)
      }
    >
      {sidebar ? content : <View className={THREAD_LIST_ROW_CONTENT_CLASS_NAME}>{content}</View>}
    </RowPressable>
  );
  if (threadId === null && (!tasks || tasksOnly))
    return <View style={appearance.swipeContainerStyle}>{row}</View>;
  return (
    <View style={appearance.swipeContainerStyle}>
      <Menu
        shouldOpenOnLongPress
        accessibilityLabel={accessibilityLabel}
        actions={[
          ...(tasks && !threadId ? [{ id: "tasks", title: gt`Work`, image: "checklist" }] : []),
          ...(threadId === null
            ? []
            : [{ id: "details", title: gt`Work`, image: ORCHESTRATOR_SYMBOL }]),
          ...(canOperate && threadId !== null
            ? [
                {
                  id: "archive",
                  title: gt({ context: "verb, archives an orchestrator's chat" })`Archive chat`,
                  image: "archivebox",
                },
                {
                  id: "delete",
                  title: gt({ context: "verb, deletes an orchestrator's chat" })`Delete chat`,
                  image: "trash",
                  attributes: { destructive: true },
                },
              ]
            : []),
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "tasks") return openTasks();
          if (threadId === null) return;
          if (nativeEvent.event === "details") {
            navigation.navigate("ThreadOrchestrator", { environmentId, threadId });
            return;
          }
          const thread = appAtomRegistry.get(
            environmentThreadShells.threadShellAtom({ environmentId, threadId }),
          );
          if (thread === null) return;
          if (nativeEvent.event === "archive") props.onArchive(thread);
          if (nativeEvent.event === "delete") props.onDelete(thread);
        }}
      >
        {row}
      </Menu>
    </View>
  );
}
