import { useThreadInspectorPreviewOpener } from "../thread/threadInspectorContext.ts";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { workTaskAction } from "@t3tools/client-runtime/project-work";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  selectWorkDependencies,
  workBranches,
  WAITING_ON,
  type WorkBranch,
  type WorkWait,
  orchestratorEvidenceLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestratorTask } from "@t3tools/contracts/orchestrators";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { textDirection } from "@t3tools/shared/textDirection";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

export const description = (...parts: ReadonlyArray<string | null | undefined>) =>
  parts.filter(Boolean).join(" · ");

export function Note({ text }: { readonly text: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 14, paddingRight: 14 }}
    >
      {text}
    </Text>
  );
}

export function CancelLaunch({
  environmentId,
  threadId,
  title,
}: ScopedThreadRef & { readonly title: string }) {
  const m = useMessages();
  const theme = useTheme();
  const allowed = useAtomValue(orchestrators.setAgent.permissionAtom(environmentId));
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const [pending, setPending] = useState(false);
  if (!allowed || !connected) return null;
  const label = m(msg("Remove from queue"));
  const cancel = async () => {
    if (pending) return;
    setPending(true);
    try {
      if (
        !(await confirmAlert({
          title: label,
          message: title,
          confirmTitle: label,
          destructive: true,
        }))
      )
        return;
      const result = await runAtomCommand(appAtomRegistry, orchestrators.setAgent, {
        environmentId,
        input: { threadId, orchestratorThreadId: null, queuedOnly: true },
      });
      if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
        void showAlert(
          m(msg("Could not remove the chat")),
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
        );
      }
    } finally {
      setPending(false);
    }
  };
  return (
    <GroupedRow
      title={label}
      tint={theme.danger}
      disabled={pending}
      onPress={() => void cancel()}
    />
  );
}

/** Asks first, then restores a task's chat. Undefined where this connection can't. */
export function useUnarchiveTask(environmentId: EnvironmentId) {
  const m = useMessages();
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!allowed || !connected) return undefined;
  return async (
    { threadId, title }: { readonly threadId: ThreadId; readonly title: string },
    onRestored: () => void,
  ) => {
    if (
      !(await confirmAlert({
        title: m(msg`Unarchive ${{ title }}`),
        message: "",
        confirmTitle: m(msg({ context: "verb, swipe action" })`Unarchive`),
      }))
    )
      return;
    const restored = await runAtomCommand(appAtomRegistry, threadEnvironment.unarchive, {
      environmentId,
      input: { threadId },
    });
    if (restored._tag === "Success") onRestored();
    else if (!isAtomCommandInterrupted(restored))
      void showAlert(
        m(msg("Could not unarchive thread")),
        errorDisplayMessage(squashAtomCommandFailure(restored), m) ?? m(msg("Try again.")),
      );
  };
}

/** Finishes, reopens or wakes a task's chat. Undefined where this connection can't. */
export function useSettleTask(environmentId: EnvironmentId) {
  const m = useMessages();
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (all) => all.get(environmentId)?.connection.phase === "connected",
  );
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!allowed || !connected) return undefined;
  return async (threadId: ThreadId, action: NonNullable<ReturnType<typeof workTaskAction>>) => {
    const key = threadKey({ environmentId, threadId });
    if (action === "reopen") ThreadUndo.invalidate("settle", key);
    if (action === "wake") ThreadUndo.invalidate("snooze", key);
    const options = { reportFailure: false };
    const result =
      action === "finish"
        ? await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.settle,
            { environmentId, input: { threadId } },
            options,
          )
        : await runAtomCommand(
            appAtomRegistry,
            action === "reopen" ? threadEnvironment.unsettle : threadEnvironment.unsnooze,
            { environmentId, input: { threadId, reason: "user" } },
            options,
          );
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    void showAlert(
      action === "finish"
        ? m(msg("Could not finish thread"))
        : action === "reopen"
          ? m(msg("Could not reopen thread"))
          : m(msg("Could not wake thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  };
}

export function useOpenWorkThread() {
  const preview = useThreadInspectorPreviewOpener();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (target: ScopedThreadRef & { readonly title: string; readonly subtitle: string }) => {
    if (preview) {
      const { environmentId, threadId, title } = target;
      preview({ type: "thread", environmentId, threadId, title, fromAgents: true });
    } else {
      navigation.push("Thread", target);
    }
  };
}

// Nitro has no layout direction prop. Read the device locale independently of catalog fallback.
function deviceLayoutIsRtl() {
  try {
    const tag = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof Intl.Locale === "function") {
      const locale: Intl.Locale & {
        getTextInfo?: () => { direction?: string | undefined };
        textInfo?: { direction?: string | undefined };
      } = new Intl.Locale(tag);
      const info = locale.getTextInfo?.() ?? locale.textInfo;
      if (info) return info.direction === "rtl";
      const script = locale.maximize?.().script;
      if (script) return /^(Arab|Hebr|Thaa|Syrc|Nkoo|Adlm|Rohg)$/.test(script);
    }
    return /^(ar|fa|he|iw|ur|ps|dv|yi|ckb)(-|$)|-(Arab|Hebr|Thaa|Syrc)(-|$)/i.test(tag);
  } catch {
    return false;
  }
}

export function WorkDependencies(root: WorkWait) {
  const m = useMessages();
  const theme = useTheme();
  const openThread = useOpenWorkThread();
  const read = useEnvironmentScope(root.environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(root.environmentId, AuthSourceControlWriteScope);
  const index = useAtomValue(orchestrators.workDependenciesAtom(root.environmentId), (value) =>
    read ? selectWorkDependencies(value, root) : null,
  );
  const [expanded, setExpanded] = useState<readonly ThreadId[]>([]);
  if (!read || !index) return null;
  const branches = workBranches(index, root, expanded, canWrite, m);
  if (!branches.length) return null;
  const heading = m(WAITING_ON);
  const rtl = deviceLayoutIsRtl();
  const flexDirection = rtl ? "row-reverse" : "row";
  const background = theme.tertiary;

  function list(rows: readonly WorkBranch[], depth: number): ReactNode {
    return rows.map(({ id, target, title, status, state, toggle, children }, i) => {
      const icon =
        state === "needs-you"
          ? "exclamationmark.circle"
          : state === "blocked" || state === "stopped"
            ? "exclamationmark.triangle"
            : state === "working"
              ? "circle.dashed"
              : state === "ready"
                ? "arrow.up.circle"
                : state === "queued"
                  ? "list.number"
                  : "clock";
      const open = children.length > 0;
      return (
        <View key={id} layout={{ flexDirection }}>
          <View layout={{ width: 16, alignItems: rtl ? "flex-end" : "flex-start" }}>
            <View layout={{ width: 1, height: 18 }} style={{ background }} />
            <View layout={{ width: 11, height: 1 }} style={{ background }} />
            {i + 1 < rows.length && <View layout={{ width: 1, flex: 1 }} style={{ background }} />}
          </View>
          <View layout={{ flex: 1 }}>
            <View layout={{ flexDirection, alignItems: "flex-start" }}>
              <View layout={{ flexDirection, flex: 1, gap: 6, minHeight: 44, paddingVertical: 6 }}>
                <View layout={{ paddingTop: 4 }}>
                  <Icon
                    name={icon}
                    size={15}
                    color={state === "blocked" ? theme.danger : theme.secondary}
                  />
                </View>
                <View layout={{ flex: 1 }}>
                  <Text
                    fontSize={15}
                    lineHeight={19}
                    numberOfLines={0}
                    textAlign={textDirection(title) === "rtl" ? "end" : "start"}
                    color={target ? theme.primaryText : theme.secondary}
                  >
                    {title}
                  </Text>
                  <Text
                    fontSize={13}
                    lineHeight={17}
                    numberOfLines={0}
                    color={theme.secondary}
                    textAlign={rtl ? "end" : "start"}
                  >
                    {status}
                  </Text>
                </View>
                {target && (
                  <MenuOverlay
                    accessibilityTitle={`${m(msg`Open prerequisite ${{ title }}`)}, ${status}`}
                    items={[]}
                    onSelect={() => {}}
                    onPress={() => openThread({ ...target, title, subtitle: status })}
                  />
                )}
              </View>
              {toggle && (
                <View
                  layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                >
                  <Icon
                    name={open ? "chevron.up" : "chevron.down"}
                    size={14}
                    color={theme.primaryText}
                  />
                  <MenuOverlay
                    accessibilityTitle={toggle.label}
                    items={[]}
                    onSelect={() => {}}
                    onPress={() => setExpanded(toggle.path)}
                  />
                </View>
              )}
            </View>
            {open && (
              <View
                layout={{
                  marginLeft: !rtl && depth >= 3 ? -16 : 0,
                  marginRight: rtl && depth >= 3 ? -16 : 0,
                }}
              >
                {list(children, depth + 1)}
              </View>
            )}
          </View>
        </View>
      );
    });
  }
  return (
    <View layout={{ paddingHorizontal: 18, paddingVertical: 6 }}>
      <Text fontSize={14} lineHeight={20} color={theme.secondary} textAlign={rtl ? "end" : "start"}>
        {heading}
      </Text>
      {list(branches, 0)}
    </View>
  );
}

export function Delivery({
  task,
  label,
  next,
}: {
  readonly task: OrchestratorTask;
  readonly label: string | null;
  readonly next?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const latest = task.evidence.at(-1);
  const now = useNowMinuteMs();
  return (
    <View layout={{ paddingTop: 10, paddingBottom: 10, gap: 6 }}>
      {label ? <Note text={label} /> : null}
      {next ? (
        <Note
          text={description(
            m(msg({ context: "label before a task's next step" })`Next`),
            task.nextAction,
          )}
        />
      ) : null}
      {latest ? (
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ gap: 5, paddingLeft: 14, paddingRight: 14, paddingTop: 6, paddingBottom: 6 }}
        >
          {(expanded ? task.evidence : [latest]).map((proof) => (
            <Text
              key={`${proof.stage}:${proof.target ?? ""}:${proof.at}`}
              color={theme.primary}
              fontSize={14}
              numberOfLines={expanded ? 0 : 1}
            >
              {description(
                orchestratorEvidenceLabel(proof.stage, m),
                proof.target,
                proof.detail,
                expanded ? formatCompactRelativeTime(proof.at, m, now) : null,
              )}
            </Text>
          ))}
        </Pressable>
      ) : null}
    </View>
  );
}
