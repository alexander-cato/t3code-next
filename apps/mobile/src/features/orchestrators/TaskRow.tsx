import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  orchestratorDeliveryLabel,
  orchestratorEvidenceLabel,
  projectTaskDetails,
  projectTaskStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestratorHistoryItem,
  type OrchestratorTask,
  type ProjectTask,
  type ProjectTaskState,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { relativeTime } from "../../lib/time";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useReturnToThread } from "../threads/thread-inspector-navigation";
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

export function TaskRow({
  environmentId,
  entry,
  projectTitle,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: OrchestratorHistoryItem | ProjectTask;
  readonly connected: boolean;
  readonly projectTitle?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const canUnarchive =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && connected;
  const unarchive = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  const returnToThread = useReturnToThread();
  const item = "state" in entry ? entry : null;
  const ref = { environmentId, threadId: item?.queuedLaunch ? item.ownerThreadId : entry.threadId };
  const archived = entry.archived === true || item?.state === "archived";
  const owner = useOrchestratorOwnershipLabel(
    item && item.ownerThreadId !== item.threadId ? (item.ownerTitle ?? gt`Orchestrator`) : null,
  );
  const next = gt({ context: "label before a task's next step" })`Next`;
  const description = item
    ? [
        chatDescription(
          projectTaskStateLabel(item.state, m),
          owner ?? (item.userStarted ? gt`You` : null),
          relativeTime(item.updatedAt, undefined, m),
        ),
        projectTaskDetails(item, m).join(" · "),
        item.task && item.state !== "stopped" && item.state !== "complete" && !archived
          ? `${next} · ${item.task.nextAction}`
          : null,
      ]
        .filter(Boolean)
        .join("\n")
    : chatDescription(
        archived ? gt`Archived` : null,
        projectTitle,
        orchestratorDeliveryLabel(entry, m),
        relativeTime(entry.updatedAt, undefined, m),
      );
  const restore = async () => {
    const result = await unarchive({ environmentId, input: { threadId: entry.threadId } });
    if (result._tag === "Success") returnToThread(ref);
    else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not unarchive thread`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
  };
  return (
    <View>
      <ListRow
        icon={item ? taskIcons[item.state] : undefined}
        label={entry.title}
        disabled={archived && !canUnarchive}
        description={description}
        onPress={() => {
          if (!archived) return returnToThread(ref);
          if (canUnarchive)
            Dialog.confirm({
              title: gt`Unarchive ${{ title: entry.title }}`,
              confirmText: gt({ context: "verb, swipe action" })`Unarchive`,
              onConfirm: () => void restore(),
            });
        }}
      />
      {entry.task ? <Evidence task={entry.task} /> : null}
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
              expanded ? relativeTime(evidence.at, undefined, m) : null,
            )}
          </Text>
        </View>
      ))}
    </Pressable>
  );
}
