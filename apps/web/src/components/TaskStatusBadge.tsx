import { useAtomValue } from "@effect/atom-react";
import {
  taskChipStage,
  taskChipStageLabel,
  taskChipStageColor,
  liveThreadTaskStatus,
  orchestratorChatStatusColor,
  orchestratorChatStatusLabel,
  orchestratorChatStatusTone,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { serverEnvironment } from "~/state/server";
import type { TaskStatus } from "./ui/task-status-badge";
export {
  animateSidebarResult,
  RunningTaskGlyph,
  TaskStatusBadge,
  useTaskStatusChanges,
} from "./ui/task-status-badge";

const noSettings = Atom.make(null);

export function useThreadTaskStatus(shell: EnvironmentThreadShell | null):
  | (TaskStatus & {
      readonly quiet: boolean;
      readonly stage: Pick<TaskStatus, "label" | "color"> | null;
    })
  | null {
  const messages = useMessages();
  const settings = useAtomValue(
    shell === null ? noSettings : serverEnvironment.settingsValueAtom(shell.environmentId),
  );
  const status = liveThreadTaskStatus(shell);
  if (shell === null || status === null) return null;
  const label = orchestratorChatStatusLabel(status, messages);
  const color = orchestratorChatStatusColor(status);
  const position = taskChipStage(shell, settings);
  const stageLabel = taskChipStageLabel(position, label, messages);
  return {
    color,
    label,
    stage:
      position && stageLabel ? { label: stageLabel, color: taskChipStageColor(position) } : null,
    running: color === "working",
    quiet: orchestratorChatStatusTone(status) === "done",
  };
}
