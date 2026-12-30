import { ThreadApproval } from "../threads/ChildThreadApprovals";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { QuestionAnswer } from "../threads/NextActions";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";

import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ReactNode } from "react";
import * as Haptics from "expo-haptics";
import { useNavigateToPullRequest } from "../../native/useOpenPullRequest";
import { orchestratorRequestRowsAtom } from "../../state/threads";
import {
  orchestratorEnvironment,
  useCanSetOrchestratorAgent,
  useOrchestratorOwner,
} from "../../state/orchestrators";
import { canBeAgent, useSetOrchestratorAgent } from "./useOrchestratorActions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { workTaskAction } from "@t3tools/client-runtime/project-work";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  selectWorkDependencies,
  workBranches,
  WAITING_ON,
  type WorkBranch,
  type WorkWait,
  orchestratorDeliveryLabel,
  type OrchestratorRequestRow,
  orchestratorRequestRowCopy,
  orchestratorEvidenceLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { type ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type OrchestratorHistoryItem,
  type OrchestratorTask,
  type ProjectTask,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { useOrchestratorOwnershipLabel } from "./OrchestratorOwnership";

export const chatDescription = (...parts: ReadonlyArray<string | null | undefined>) =>
  parts.filter(Boolean).join(" · ") || undefined;

export const taskIcons = {
  "needs-you": "exclamationmark.circle",
  working: "circle.dashed",
  waiting: "clock",
  blocked: "exclamationmark.triangle",
  complete: "checkmark.circle",
  ready: "arrow.up.circle",
  stopped: "stop.fill",
  archived: "archivebox",
  queued: "list.number",
  snoozed: "moon",
} as const satisfies Record<ProjectTaskState, AppSymbolName>;

/** The one change a task's row offers in its menu. */
export function useTaskAction(
  environmentId: EnvironmentId,
  item: ProjectTask | null,
  shell: EnvironmentThreadShell | null,
  connected: boolean,
): Parameters<typeof ActionRow>[0]["action"] {
  const gt = useGT();
  const supervisor = useOrchestratorOwner(
    item && { environmentId, threadId: item.queuedLaunch ? item.ownerThreadId : item.threadId },
  );
  const canSet = useCanSetOrchestratorAgent(environmentId);
  const setAgent = useSetOrchestratorAgent();
  if (!connected || !canSet || !item || item.archived === true || item.state === "archived")
    return null;
  const ref = { environmentId, threadId: item.threadId };
  if (item.queuedLaunch)
    return {
      title: gt`Remove from queue`,
      destructive: true,
      run: () => void setAgent.cancelLaunch(ref),
    };
  if (supervisor)
    return {
      title: gt`Remove from orchestrator`,
      destructive: true,
      run: () => void setAgent.remove(ref),
    };
  return shell && canBeAgent(shell)
    ? { title: gt`Add to orchestrator`, run: () => void setAgent.add(ref, item.projectId) }
    : null;
}

/** Asks first, then restores a task's chat. Undefined where this connection can't. */
export function useUnarchiveTask(environmentId: EnvironmentId, connected: boolean) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && connected;
  const unarchive = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  if (!allowed) return undefined;
  const restore = async (threadId: ThreadId, onRestored: () => void) => {
    const result = await unarchive({ environmentId, input: { threadId } });
    if (result._tag === "Success") onRestored();
    else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not unarchive thread`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
  };
  return (
    { threadId, title }: { readonly threadId: ThreadId; readonly title: string },
    onRestored: () => void,
  ) =>
    Dialog.confirm({
      title: gt`Unarchive ${{ title }}`,
      confirmText: gt({ context: "verb, swipe action" })`Unarchive`,
      onConfirm: () => void restore(threadId, onRestored),
    });
}

/** Finishes, reopens or wakes a task's chat. Undefined where this connection can't. */
export function useSettleTask(environmentId: EnvironmentId, connected: boolean) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && connected;
  const settle = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettle = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const unsnooze = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  if (!allowed) return undefined;
  return async (threadId: ThreadId, action: NonNullable<ReturnType<typeof workTaskAction>>) => {
    void Haptics.selectionAsync();
    const key = scopedThreadKey(environmentId, threadId);
    if (action === "reopen") ThreadUndo.invalidate("settle", key);
    if (action === "wake") ThreadUndo.invalidate("snooze", key);
    const result =
      action === "finish"
        ? await settle({ environmentId, input: { threadId } })
        : action === "reopen"
          ? await unsettle({ environmentId, input: { threadId, reason: "user" } })
          : await unsnooze({ environmentId, input: { threadId, reason: "user" } });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      action === "finish"
        ? gt`Could not finish thread`
        : action === "reopen"
          ? gt`Could not reopen thread`
          : gt`Could not wake thread`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };
}

/** Opens what a request needs: its place in the chat, or the pull request whose checks wait. */
export function useOpenRequest(onOpen?: (ref: ScopedThreadRef) => void) {
  const pushThread = useOpenThread();
  const openPullRequest = useNavigateToPullRequest({ replace: false });
  return ({ source, status, timelineItemId }: OrchestratorRequestRow) => {
    void Haptics.selectionAsync();
    if (status.phase === "ci-approval") {
      void openPullRequest(status.pr.url, {
        environmentId: source.environmentId,
        projectId: source.projectId,
      });
      return;
    }
    const ref = { environmentId: source.environmentId, threadId: source.id };
    if (timelineItemId !== null) requestThreadMessageJump(threadKey(ref), timelineItemId);
    (onOpen ?? pushThread)(ref);
  };
}

export function TaskRow({
  environmentId,
  entry,
  projectTitle,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: OrchestratorHistoryItem;
  readonly connected: boolean;
  readonly projectTitle?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const unarchive = useUnarchiveTask(environmentId, connected);
  const openThread = useOpenThread();
  const open = () => openThread({ environmentId, threadId: entry.threadId });
  return (
    <View>
      <ActionRow
        action={null}
        icon="clock"
        label={entry.title}
        description={chatDescription(
          entry.archived ? gt`Archived` : null,
          projectTitle,
          orchestratorDeliveryLabel(entry, m),
          formatCompactRelativeTime(entry.updatedAt, m),
        )}
        onPress={entry.archived ? unarchive && (() => unarchive(entry, open)) : open}
      />
      {entry.task ? <Evidence task={entry.task} /> : null}
    </View>
  );
}

export function WorkDependencies({
  onOpen,
  ...root
}: WorkWait & { readonly onOpen?: ((ref: ScopedThreadRef) => void) | undefined }) {
  const m = useMessages();
  const push = useOpenThread();
  const read = useEnvironmentScope(root.environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(root.environmentId, AuthSourceControlWriteScope);
  const index = useAtomValue(
    orchestratorEnvironment.workDependenciesAtom(root.environmentId),
    (value) => (read ? selectWorkDependencies(value, root) : null),
  );
  const [expanded, setExpanded] = useState<readonly ThreadId[]>([]);
  if (!read || !index) return null;
  const branches = workBranches(index, root, expanded, canWrite, m);
  if (!branches.length) return null;

  function list(rows: readonly WorkBranch[], depth: number): ReactNode {
    return rows.map(({ id, title, target, status, state, toggle, children }, i) => {
      const open = children.length > 0;
      return (
        <View key={id} className="flex-row">
          <View style={{ width: 16 }} accessible={false}>
            <View className="bg-foreground-muted opacity-50" style={{ width: 1, height: 19 }} />
            <View className="bg-foreground-muted opacity-50" style={{ width: 11, height: 1 }} />
            {i + 1 < rows.length && (
              <View className="flex-1 bg-foreground-muted opacity-50" style={{ width: 1 }} />
            )}
          </View>
          <View className="min-w-0 flex-1">
            <View className="flex-row items-start">
              <Pressable
                className="min-h-11 min-w-0 flex-1 flex-row items-start gap-2 py-2 active:opacity-60"
                disabled={!target}
                accessibilityRole={target ? "link" : "text"}
                accessibilityLabel={chatDescription(
                  target ? m(msg`Open prerequisite ${{ title }}`) : title,
                  status,
                )}
                onPress={() => {
                  if (target) (onOpen ?? push)(target);
                }}
              >
                <View className="pt-1">
                  <SymbolView
                    name={taskIcons[state]}
                    size={15}
                    tintColorClassName="accent-icon-muted"
                  />
                </View>
                <View className="min-w-0 flex-1">
                  <Text
                    textRole="footnote"
                    className={target ? "text-accent-foreground" : "text-foreground-muted"}
                  >
                    {title}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {status}
                  </Text>
                </View>
              </Pressable>
              {toggle && (
                <Pressable
                  className="size-11 items-center justify-center active:opacity-60"
                  accessibilityRole="button"
                  accessibilityLabel={toggle.label}
                  accessibilityState={{ expanded: open }}
                  onPress={() => setExpanded(toggle.path)}
                >
                  <SymbolView
                    name={open ? "chevron.up" : "chevron.down"}
                    size={14}
                    tintColorClassName="accent-icon"
                  />
                </Pressable>
              )}
            </View>
            {open && (
              <View style={{ marginStart: depth >= 3 ? -16 : 0 }}>{list(children, depth + 1)}</View>
            )}
          </View>
        </View>
      );
    });
  }
  return (
    <View className="px-4 pb-2">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {m(WAITING_ON)}
      </Text>
      <View style={{ paddingStart: 6 }}>{list(branches, 0)}</View>
    </View>
  );
}

export function Evidence({ task }: { readonly task: OrchestratorTask }) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const latest = task.evidence.at(-1);
  if (!latest) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      className="min-h-11 gap-1 px-4 pb-3 active:opacity-60"
      onPress={() => setExpanded(!expanded)}
    >
      {(expanded ? task.evidence : [latest]).map((evidence) => (
        <View
          key={`${evidence.stage}:${evidence.target ?? ""}:${evidence.at}`}
          className="flex-row items-center gap-1.5"
        >
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-icon-muted"
          />
          <Text
            className="min-w-0 flex-1 text-xs text-foreground-muted"
            numberOfLines={expanded ? undefined : 1}
          >
            {chatDescription(
              orchestratorEvidenceLabel(evidence.stage, m),
              evidence.target,
              evidence.detail,
              expanded ? formatCompactRelativeTime(evidence.at, m) : null,
            )}
          </Text>
        </View>
      ))}
    </Pressable>
  );
}

/** A row that opens something, with a menu for its one action beside it. */
export function ActionRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly description?: string | undefined;
  readonly ownerTitle?: string | undefined;
  readonly meta?: ReactNode;
  readonly request?: { readonly action: string; readonly detail: string | undefined };
  readonly onPress: (() => void) | undefined;
  readonly action: {
    readonly title: string;
    readonly chatTitle?: string;
    readonly destructive?: boolean;
    readonly run: () => void;
  } | null;
}) {
  const gt = useGT();
  const { action, request } = props;
  const ownershipLabel = useOrchestratorOwnershipLabel(props.ownerTitle ?? null);
  const description = chatDescription(ownershipLabel, props.description);
  return (
    <View className="flex-row items-center bg-grouped-card">
      <View className="min-w-0 flex-1">
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={
            request || props.meta === undefined
              ? [request?.action, props.label, description, request?.detail]
                  .filter(Boolean)
                  .join(", ")
              : undefined
          }
          disabled={props.onPress === undefined}
          onPress={props.onPress}
        >
          <ListRowLayout
            icon={props.icon}
            label={props.label}
            description={description}
            meta={
              request ? (
                <>
                  <ChatReason detail={request.detail} />
                  <Text textRole="footnote" className="font-t3-medium text-accent-foreground">
                    {request.action}
                  </Text>
                </>
              ) : (
                props.meta
              )
            }
          />
        </RowPressable>
      </View>
      {action === null ? null : (
        <Menu
          actions={[
            {
              id: "action",
              title: action.title,
              attributes: { destructive: action.destructive ?? false },
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "action") action.run();
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Actions for ${{ title: action.chatTitle ?? props.label }}`}
            className="size-14 items-center justify-center active:opacity-60"
          >
            <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon" />
          </Pressable>
        </Menu>
      )}
    </View>
  );
}

export function RequestChatRows({
  chat,
  ownerTitle,
  projectTitle,
  taskStage,
  action,
}: {
  readonly chat: EnvironmentThreadShell;
  readonly ownerTitle: string | undefined;
  readonly projectTitle: string | undefined;
  readonly taskStage: string | null;
  readonly action: Parameters<typeof ActionRow>[0]["action"];
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const openRequest = useOpenRequest();
  const requests = useAtomValue(orchestratorRequestRowsAtom(chat));

  if (requests.length === 0) {
    return (
      <ActionRow
        icon="exclamationmark.circle"
        label={chat.title}
        description={chatDescription(projectTitle, taskStage, gt`Open chat`)}
        ownerTitle={ownerTitle}
        onPress={() => openThread({ environmentId: chat.environmentId, threadId: chat.id })}
        action={action}
      />
    );
  }

  const grouped = requests.every(
    ({ source }) => source.id !== chat.id || source.environmentId !== chat.environmentId,
  );
  return (
    <View>
      {grouped && (
        <Text textRole="footnote" className="px-4 pt-3 font-t3-medium text-foreground-muted">
          {chatDescription(chat.title, taskStage)}
        </Text>
      )}
      {requests.map((request, index) => {
        const { source, status, detail } = request;
        const ref = { environmentId: source.environmentId, threadId: source.id };
        const copy = orchestratorRequestRowCopy(request, m);
        const sourceIsChat = source.id === chat.id && source.environmentId === chat.environmentId;
        return (
          <View key={threadKey(ref)}>
            <ActionRow
              icon={
                status.phase === "question" && !request.userOnly
                  ? "questionmark.bubble"
                  : "exclamationmark.circle"
              }
              label={source.title}
              ownerTitle={ownerTitle}
              description={chatDescription(
                sourceIsChat ? taskStage : null,
                copy.kind,
                copy.count,
                projectTitle,
              )}
              request={{
                action: copy.action,
                detail:
                  status.phase === "question" && !request.userOnly && request.questions.length
                    ? undefined
                    : detail,
              }}
              onPress={() => openRequest(request)}
              action={index === 0 && action !== null ? { ...action, chatTitle: chat.title } : null}
            />
            {request.approvals.map(
              (approval) =>
                approval.accessRequest && (
                  <View key={approval.requestId} className="px-3 pb-2">
                    <ThreadApproval
                      heading={false}
                      entry={{ thread: ref, title: source.title, approval }}
                    />
                  </View>
                ),
            )}
            {request.questions.map((prompt) => (
              <QuestionAnswer key={prompt.requestId} threadRef={ref} request={prompt} />
            ))}
          </View>
        );
      })}
    </View>
  );
}

export function ChatReason({ detail }: { readonly detail: string | undefined }) {
  return detail ? (
    <Text textRole="footnote" className="text-foreground-muted">
      {detail}
    </Text>
  ) : null;
}
