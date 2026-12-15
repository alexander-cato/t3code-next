import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  PROJECT_SHELF_LABELS,
  projectWaitingExactLabel,
  projectWaitingLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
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
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";
import { useThreadListV2RowAppearance } from "../threads/thread-list-v2-items";
import {
  selectedThreadRowColors,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
} from "../threads/thread-list-v2-row-appearance";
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
    case "v2-orchestrators":
      return <OrchestratorsHeader item={item} pane={pane} />;
    case "v2-orchestrator":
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
    case "v2-orchestrators-more":
      return <ShowMoreRow hiddenCount={item.hiddenCount} pane={pane} />;
    case "v2-threads-header":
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
  const projectRef = { environmentId, projectId: project.id };
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const environmentLabel = useAtomValue(savedConnectionsByIdAtom, (connections) =>
    item.showsEnvironment ? (connections[environmentId]?.environmentLabel ?? null) : null,
  );
  const sidebar = props.pane === "sidebar";
  const appearance = useThreadListV2RowAppearance(sidebar, selected);
  const mutedClassName = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : appearance.tertiaryForegroundClassName;
  const copy =
    item.state === null || item.state === "waiting" || item.state === "inbox"
      ? null
      : PROJECT_CHAT_STATE_COPY[item.state];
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
  const content = (
    <View className="min-h-6 flex-row items-center gap-2.5">
      <ProjectFavicon
        environmentId={environmentId}
        faviconPath={project.faviconPath}
        projectIcon={project.projectIcon}
        size={20}
        projectTitle={project.title}
        workspaceRoot={project.workspaceRoot}
      />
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
            {project.title}
          </Text>
          {environmentLabel === null ? null : (
            <Text numberOfLines={1} className={cn("min-w-0 shrink text-xs", mutedClassName)}>
              {environmentLabel}
            </Text>
          )}
        </View>
        {item.preview ? (
          <Text numberOfLines={1} className={cn("text-xs", mutedClassName)}>
            {item.preview}
          </Text>
        ) : null}
      </View>
      {status !== null ? (
        <Text
          className={cn(
            "text-xs tabular-nums",
            !selected && item.state === "needs-you" && "rounded-full bg-warning px-1.5",
            statusClassName,
          )}
        >
          {status}
        </Text>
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
  const accessibilityLabel = [project.title, environmentLabel, exactWait ?? status, item.preview]
    .filter(Boolean)
    .join(", ");
  const row = (
    <RowPressable
      // A recycled cell must not keep another row's press state.
      key={item.key}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={gt`Opens the project's orchestrator`}
      accessibilityState={{ selected, ...(item.hasAgents ? { expanded: item.expanded } : {}) }}
      accessibilityActions={item.hasAgents ? [{ name: "toggleAgents", label: toggleLabel }] : []}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "toggleAgents") toggle();
      }}
      className={appearance.className}
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      style={appearance.cardStyle}
      onPress={() => void openOrchestrator(projectRef, threadId)}
    >
      {sidebar ? content : <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{content}</View>}
    </RowPressable>
  );
  if (threadId === null) return <View style={appearance.swipeContainerStyle}>{row}</View>;
  return (
    <View style={appearance.swipeContainerStyle}>
      <Menu
        shouldOpenOnLongPress
        accessibilityLabel={accessibilityLabel}
        actions={[
          { id: "details", title: gt`Chats and context`, image: ORCHESTRATOR_SYMBOL },
          ...(canOperate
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
