import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  ORCHESTRATOR_WORK_LABELS,
  projectTaskStateLabel,
  ORCHESTRATOR_WORK_SECTIONS,
  orchestratorNeedsYouRequestCount,
  orchestratorWorkGroups,
  type OrchestratorWorkItem,
  orchestratorProjectActivityPreview,
  type EnvironmentOrchestrator,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
  type OrchestratorBrief,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Platform, Pressable, ScrollView, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { enrichedThreadLinkCustomization } from "../../native/useEnrichedLinkVariants";
import {
  orchestratorEnvironment,
  useOrchestrator,
  useOrchestratorWork,
  useCanReadProjectTasks,
} from "../../state/orchestrators";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useOpenThreadLink } from "../threads/useOpenThreadLink";
import { OrchestratorActivity } from "./OrchestratorActivity";
import { useOrchestratorSubscriptions } from "./useOrchestratorSubscriptions";

/** The half line shows there is more to scroll to. */
const BRIEF_LINES = 6.5;
/** Below this much room under the header, the brief would leave too little for the messages. */
const MIN_HEIGHT_FOR_BRIEF = 480;

export const showsOrchestratorPanel = (thread: Pick<EnvironmentThreadShell, "id" | "archivedAt">) =>
  isOrchestratorThreadId(thread.id) && thread.archivedAt === null;

/**
 * Where the project stands, pinned over the top of its orchestrator's messages. The keyboard hides
 * the brief without reporting a new height, so the messages below do not move.
 */
export function OrchestratorPanel(props: {
  readonly thread: EnvironmentThreadShell;
  /** How far the header covers the screen's top. */
  readonly headerHeight: number;
  readonly screenHeight: number;
  readonly keyboardHeight: number;
  readonly contentMaxWidth: number | undefined;
  readonly sideInsets: { readonly left: number; readonly right: number };
  readonly onHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, projectId, id: threadId } = props.thread;
  const ref = { environmentId, threadId };
  const projectTasks = useCanReadProjectTasks(environmentId);
  const orchestrator = useOrchestrator(ref);
  const listed = useAtomValue(orchestratorEnvironment.isListedOrchestratorAtom(ref));
  const shellStatus = useAtomValue(environmentShell.statusAtom(environmentId));
  const { items: work, queue } = useOrchestratorWork(ref);
  const permitted =
    useEnvironmentScope(environmentId, CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.orchestratorsBrief]) &&
    !isGlobalOrchestratorThreadId(threadId);
  const focused = useIsFocused();
  const appActive = useAppActive();
  const collapsed = useAtomValue(
    mobilePreferencesAtom,
    (preferences) =>
      !AsyncResult.isSuccess(preferences) || preferences.value.orchestratorBriefCollapsed !== false,
  );
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const room = props.screenHeight - props.headerHeight;
  const fits = room >= MIN_HEIGHT_FOR_BRIEF;
  const showsBrief = permitted && fits && !collapsed;
  const keyboardHidesBrief = showsBrief && room - props.keyboardHeight < MIN_HEIGHT_FOR_BRIEF;
  const briefOpen = showsBrief && !keyboardHidesBrief;
  // Watching a brief has a model write it, so only a brief the user can see is watched.
  const watched = useEnvironmentQuery(
    briefOpen && focused && appActive
      ? orchestratorEnvironment.brief({ environmentId, input: { projectId } })
      : null,
  );
  // The last one stays up while a sheet covers the chat or the connection drops.
  const [brief, setBrief] = useState(watched.data);
  if (watched.data !== null && watched.data !== brief) setBrief(watched.data);

  const active = work.filter(({ section }) => section === "progress");
  const preview =
    listed && shellStatus === "live" && room - props.keyboardHeight >= MIN_HEIGHT_FOR_BRIEF
      ? orchestratorProjectActivityPreview(
          active.map(({ chat }) => chat),
          threadId,
          2,
        )
      : null;
  const inbox = work.filter(({ section }) => section === "inbox");
  const { progress } = orchestratorWorkGroups(work, queue);
  const project = projectTasks && !isGlobalOrchestratorThreadId(threadId);
  const counts = {
    inbox: orchestratorNeedsYouRequestCount(inbox.map(({ chat }) => chat)),
    progress: progress.working + progress.waiting + progress.blocked + progress.queued,
    ready: work.filter(({ section }) => section === "ready").length,
  };
  const queued = project ? progress.queued : 0;
  const quiet = counts.inbox + counts.progress + counts.ready === 0;
  return (
    <View
      className={cn(
        "absolute inset-x-0 top-0 border-b border-border",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
      )}
      style={{
        paddingTop: props.headerHeight,
        paddingLeft: props.sideInsets.left,
        paddingRight: props.sideInsets.right,
      }}
      onLayout={({ nativeEvent }) => {
        if (!keyboardHidesBrief)
          props.onHeightChange(Math.round(nativeEvent.layout.height - props.headerHeight));
      }}
    >
      <View className="w-full self-center px-4" style={{ maxWidth: props.contentMaxWidth }}>
        {briefOpen ? (
          <Brief
            environmentId={environmentId}
            brief={brief}
            failed={brief === null && watched.error !== null}
            hasChats={work.length > 0}
          />
        ) : null}
        <View className="flex-row items-center gap-2">
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-3">
            {ORCHESTRATOR_WORK_SECTIONS.map((section) => {
              if (section === "progress" && project) {
                return (["working", "waiting", "blocked"] as const).map((filter) => {
                  const count = progress[filter];
                  if (!count) return null;
                  return (
                    <OpenSheetButton
                      key={filter}
                      thread={ref}
                      params={{ tab: "chats", section, filter }}
                      label={`${projectTaskStateLabel(filter, messages)} · ${count}`}
                      className="text-foreground-muted"
                    />
                  );
                });
              }
              if (section === "history" ? !quiet : counts[section] === 0) return null;
              const label = messages(ORCHESTRATOR_WORK_LABELS[section]);
              return (
                <OpenSheetButton
                  key={section}
                  thread={ref}
                  params={{ tab: "chats", section }}
                  label={section === "history" ? label : `${label} · ${counts[section]}`}
                  className={
                    section === "inbox"
                      ? "font-t3-bold text-warning-foreground"
                      : section === "progress" && active.some(({ state }) => state === "working")
                        ? "font-t3-bold text-adaptive-sky-600-400"
                        : "text-foreground-muted"
                  }
                />
              );
            })}
            {queued > 0 ? (
              <OpenSheetButton
                thread={ref}
                params={{ tab: "chats", section: "progress", filter: "queued" }}
                label={gt`${{ count: queued }} queued`}
                className="text-foreground-muted"
              />
            ) : null}
            {orchestrator === null ? null : <ListeningButton orchestrator={orchestrator} />}
          </View>
          {briefOpen ? <BriefAge brief={brief} /> : null}
          {permitted && fits ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={briefOpen ? gt`Hide project summary` : gt`Show project summary`}
              accessibilityState={{ expanded: briefOpen }}
              className="-mr-4 min-h-[44px] min-w-[44px] items-center justify-center px-4 active:opacity-60 android:min-h-[48px] android:min-w-[48px]"
              onPress={() => {
                if (keyboardHidesBrief) {
                  Keyboard.dismiss();
                  return;
                }
                void savePreferences({
                  transform: (current) => ({
                    orchestratorBriefCollapsed: current.orchestratorBriefCollapsed === false,
                  }),
                });
              }}
            >
              <SymbolView
                name="chevron.down"
                size={12}
                type="monochrome"
                tintColorClassName="accent-foreground-muted"
                style={{
                  transform: [{ rotate: briefOpen ? "180deg" : "0deg" }],
                }}
              />
            </Pressable>
          ) : null}
        </View>
        {preview && preview.entries.length > 0 ? (
          <OrchestratorActivity
            environmentId={environmentId}
            entries={preview.entries.flatMap(({ chat }) =>
              active.filter((item) => item.chat === chat),
            )}
          />
        ) : null}
      </View>
    </View>
  );
}

function Brief(props: {
  readonly environmentId: EnvironmentId;
  readonly brief: OrchestratorBrief | null;
  readonly failed: boolean;
  readonly hasChats: boolean;
}) {
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const { brief } = props;
  const text = brief?.text ?? null;
  const failed = props.failed || brief?.status === "failed";
  const reading = brief?.status === "updating" || props.hasChats;
  return (
    <ScrollView
      // One height for every brief, so a new one does not move the messages.
      style={
        text !== null || reading
          ? { height: Math.round(nativeTextStyle.lineHeight * BRIEF_LINES) }
          : { flexGrow: 0 }
      }
      className="mt-2"
      contentInsetAdjustmentBehavior="never"
      scrollsToTop={false}
      keyboardShouldPersistTaps="always"
    >
      {text !== null ? (
        <SelectableMarkdownText
          markdown={text}
          textStyle={nativeTextStyle}
          linkCustomization={enrichedThreadLinkCustomization}
          onLinkPress={(href) => {
            const link = parseThreadLinkHref(href);
            if (link === null) void tryOpenWebLink(href);
            else
              openThreadLink({
                environmentId: link.environmentId ?? props.environmentId,
                threadId: link.threadId,
              });
          }}
        />
      ) : (
        <Text className="text-sm text-foreground-muted">
          {failed ? (
            <T>Couldn't write a summary. It tries again in a few minutes.</T>
          ) : reading ? (
            <T>Reading the project's chats…</T>
          ) : brief === null ? null : (
            <T>No chats yet. Tell the orchestrator what you want done.</T>
          )}
        </Text>
      )}
    </ScrollView>
  );
}

function BriefAge({ brief }: { readonly brief: OrchestratorBrief | null }) {
  if (brief === null || brief.text === null) return null;
  return (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
      {brief.status === "updating" ? (
        <T>Updating…</T>
      ) : brief.updatedAt === null ? null : (
        <T>
          Updated{" "}
          <Var>
            <RelativeTime timestamp={brief.updatedAt} />
          </Var>{" "}
          ago
        </T>
      )}
    </Text>
  );
}

function ListeningButton({ orchestrator }: { readonly orchestrator: EnvironmentOrchestrator }) {
  const gt = useGT();
  const count = useOrchestratorSubscriptions(orchestrator).subscriptions.length;
  return count === 0 ? null : (
    <OpenSheetButton
      thread={orchestrator}
      params={{ tab: "listening" }}
      label={gt`Listening to ${{ count }}`}
      className="text-foreground-muted"
    />
  );
}

function OpenSheetButton(props: {
  readonly thread: ScopedThreadRef;
  readonly params: {
    readonly tab: "chats" | "listening";
    readonly section?: OrchestratorWorkItem["section"];
    readonly filter?: ProjectTaskState;
  };
  readonly label: string;
  readonly className: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.params.section === "inbox" ? props.label : undefined}
      accessibilityHint={props.params.section ? gt`Open Work` : undefined}
      className="max-w-full min-h-[44px] min-w-[44px] justify-center active:opacity-60 android:min-h-[48px] android:min-w-[48px]"
      onPress={() => {
        Keyboard.dismiss();
        navigation.navigate("ThreadOrchestrator", {
          environmentId: props.thread.environmentId,
          threadId: props.thread.threadId,
          ...props.params,
        });
      }}
    >
      <View className="min-w-0 flex-row items-center gap-1.5">
        {props.params.section === "inbox" && (
          <SymbolView
            name="exclamationmark.circle"
            size={14}
            tintColorClassName="warning-foreground"
            accessible={false}
          />
        )}
        <Text
          accessibilityLiveRegion={props.params.section === "progress" ? "polite" : undefined}
          className={cn("shrink text-xs tabular-nums", props.className)}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}
