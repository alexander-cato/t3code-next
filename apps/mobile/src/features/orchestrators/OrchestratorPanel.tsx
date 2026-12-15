import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  isChatRunning,
  orchestratorHubChatCount,
  orchestratorHubChats,
  orchestratorNeedsYouCount,
  orchestratorNeedsYouRequestCount,
  orchestratorProjectActivityHostLabel,
  orchestratorProjectActivityLabel,
  orchestratorProjectActivityOverflowLabel,
  orchestratorProjectActivityPreview,
  type EnvironmentOrchestrator,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthSourceControlWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  isOrchestratorThreadId,
  WS_METHODS,
  type EnvironmentId,
  type OrchestratorBrief,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var, type Msg } from "gt-react-native";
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
  useOrchestratorHubHost,
  useProjectStanding,
} from "../../state/orchestrators";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useOpenThreadLink } from "../threads/useOpenThreadLink";
import { OrchestratorActivity } from "./OrchestratorActivity";
import {
  PROJECT_CHAT_STATE_COPY,
  PROJECT_CHAT_STATES,
  type ProjectChatState,
} from "./projectStatus";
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
  const orchestrator = useOrchestrator(ref);
  const listed = useAtomValue(orchestratorEnvironment.isListedOrchestratorAtom(ref));
  const shellStatus = useAtomValue(environmentShell.statusAtom(environmentId));
  const standing = useProjectStanding({ environmentId, projectId });
  const host = useOrchestratorHubHost(props.thread);
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const permitted = useEnvironmentScope(
    environmentId,
    CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.orchestratorsBrief],
  );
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

  const chats = orchestratorHubChats(standing, host, canWriteSourceControl);
  const activity =
    listed && shellStatus === "live"
      ? orchestratorProjectActivityLabel(chats.working, messages)
      : null;
  const preview =
    fits && activity !== null
      ? orchestratorProjectActivityPreview(chats.working, threadId, 2)
      : null;
  const keyboardHidesActivity =
    preview !== null &&
    preview.entries.length > 0 &&
    room - props.keyboardHeight < MIN_HEIGHT_FOR_BRIEF;
  const showActivity = preview !== null && preview.entries.length > 0 && !keyboardHidesActivity;
  const openChats = PROJECT_CHAT_STATES.flatMap((state) => {
    const count =
      state === "needs-you" ? orchestratorNeedsYouRequestCount(chats[state]) : chats[state].length;
    if (count === 0) return [];
    const label =
      state === "working"
        ? showActivity
          ? preview.host === undefined
            ? null
            : orchestratorProjectActivityHostLabel(preview.host, messages)
          : activity
        : state === "needs-you"
          ? orchestratorNeedsYouCount(count, messages, chats[state].length)
          : state === "idle"
            ? orchestratorHubChatCount(state, count, messages)
            : PROJECT_CHAT_STATE_COPY[state].count(count);
    return label === null ? [] : [{ state, label }];
  });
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
            hasChats={standing !== null}
          />
        ) : null}
        <View className="flex-row items-center gap-2">
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-3">
            {openChats.map(({ state, label }) => (
              <OpenSheetButton
                key={state}
                thread={ref}
                params={{ tab: "chats", state }}
                label={label}
                className={
                  state === "working" && !chats.working.some(isChatRunning)
                    ? "text-foreground-muted"
                    : cn(
                        state !== "idle" && "font-t3-bold",
                        PROJECT_CHAT_STATE_COPY[state].className,
                      )
                }
              />
            ))}
            {showActivity && preview.remaining > 0 ? (
              <OpenSheetButton
                thread={ref}
                params={{ tab: "chats" }}
                label={orchestratorProjectActivityOverflowLabel(preview.remaining, messages)}
                className="text-foreground-muted"
              />
            ) : null}
            {PROJECT_CHAT_STATES.every((state) => chats[state].length === 0) ? (
              <View className="min-h-[44px] justify-center android:min-h-[48px]">
                <Text className="text-xs text-foreground-muted">
                  <T>No open chats</T>
                </Text>
              </View>
            ) : null}
            {(orchestrator?.queue?.length ?? 0) > 0 ? (
              <OpenSheetButton
                thread={ref}
                params={{ tab: "chats" }}
                label={gt`${{ count: orchestrator?.queue?.length ?? 0 }} queued`}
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
        {showActivity ? (
          <OrchestratorActivity environmentId={environmentId} entries={preview.entries} />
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
  readonly params: { readonly tab: "chats" | "listening"; readonly state?: ProjectChatState };
  readonly label: string | Msg;
  readonly className: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.params.state === "needs-you" ? m(props.label) : undefined}
      accessibilityHint={props.params.state ? gt`Open orchestrator hub` : undefined}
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
        {props.params.state === "needs-you" && (
          <SymbolView
            name="exclamationmark.circle"
            size={14}
            tintColorClassName="warning-foreground"
            accessible={false}
          />
        )}
        <Text
          accessibilityLiveRegion={props.params.state === "working" ? "polite" : undefined}
          className={cn("shrink text-xs tabular-nums", props.className)}
        >
          {m(props.label)}
        </Text>
      </View>
    </Pressable>
  );
}
