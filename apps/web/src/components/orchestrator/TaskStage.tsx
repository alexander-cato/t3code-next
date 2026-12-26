import { useAtomValue } from "@effect/atom-react";
import {
  chatTaskStage,
  taskStageAccessibleLabel,
  taskStageName,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages, type TaskStagePosition } from "@t3tools/shared/taskStages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { useThreadOrchestrator } from "../../state/orchestrators";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";

/** The project's stages in order, hidden ones included, with every well-known stage present. */
function useTaskStages(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return resolveTaskStages(
    resolveProjectSettings(settings ?? DEFAULT_SERVER_SETTINGS, projectId).settings.taskStages,
  );
}

/** "Building 3/7" with a step track; the text carries the stage, so color is only a hint. */
function TaskStageIndicator({
  position,
  compact = false,
  className,
}: {
  readonly position: TaskStagePosition;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const messages = useMessages();
  const label = taskStageAccessibleLabel(position, messages);
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-muted-foreground",
        className,
      )}
    >
      <span className="sr-only">{label}</span>
      {compact ? null : (
        <span aria-hidden className="flex items-center gap-px">
          {Array.from({ length: position.steps }, (_, index) => (
            <span
              key={index}
              className={cn(
                "h-2 w-0.75 rounded-full",
                index < position.step ? "bg-foreground/60" : "bg-foreground/15",
              )}
            />
          ))}
        </span>
      )}
      <span aria-hidden className="text-foreground/85">
        {taskStageName(position.stage, messages, position.merged)}
      </span>
      <span aria-hidden className="tabular-nums">
        {position.step}/{position.steps}
      </span>
    </span>
  );
}

export function ChatTaskStage({
  chat,
  compact,
  className,
}: {
  readonly chat: EnvironmentThreadShell;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const position = chatTaskStage(chat, useTaskStages(chat.environmentId, chat.projectId));
  return position === null ? null : (
    <TaskStageIndicator position={position} compact={compact} className={className} />
  );
}

/** In the header of a chat that works for an orchestrator: its stage, and a way to correct it. */
export function ThreadTaskStageMenu({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const owner = useThreadOrchestrator(threadRef);
  const chat = useThreadShell(threadRef);
  const stages = useTaskStages(threadRef.environmentId, chat?.projectId ?? null);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const setStage = useOrchestrationCommand(threadEnvironment.setStage, { reportFailure: false });
  if (owner === null || chat === null) return null;
  const position = chatTaskStage(chat, stages);
  if (position === null) return null;

  const shown = stages.filter((stage) => stage.hidden !== true);
  const report = (stage: string | null) => {
    void setStage({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, stage },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not change the stage`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
            gt`An error occurred.`,
        });
      }
    });
  };

  return (
    <Menu>
      <MenuTrigger
        disabled={!canOperate}
        render={<Button size="xs" variant="ghost-muted" />}
        aria-label={gt`${{ stage: taskStageAccessibleLabel(position, messages) }}. Change stage`}
      >
        <TaskStageIndicator position={position} className="text-xs" />
      </MenuTrigger>
      <MenuPopup align="end" className="min-w-48">
        <MenuGroup>
          <MenuGroupLabel>{gt`Stage`}</MenuGroupLabel>
          <MenuRadioGroup value={position.stage.key} onValueChange={report}>
            {shown.map((stage) => (
              <MenuRadioItem
                key={stage.key}
                value={stage.key}
                disabled={!position.reportableStages.includes(stage)}
                closeOnClick
              >
                {taskStageName(stage, messages, stage.key === "done" && position.merged)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        {chat.stage == null ? null : (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => report(null)}>{gt`Use automatic stage`}</MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}
