import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { isListedThreadLineage, linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import { isOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

export type OrchestratorMenuId = "orchestrator-add" | "orchestrator-remove";

/** What the chats can do: join their project's orchestrator, or leave the one they work for. */
export interface OrchestratorMenuState {
  readonly canAdd: boolean;
  readonly canRemove: boolean;
}

/** Orchestrators, subagents, side chats, workflow steps and a limited link's chats cannot work for an orchestrator. */
export function canBeOrchestratorAgent(
  thread: Pick<EnvironmentThreadShell, "id" | "lineage" | "archivedAt"> &
    Partial<Pick<EnvironmentThreadShell, "delegatedFrom" | "linkOrigin">>,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.delegatedFrom == null &&
    (thread.linkOrigin == null || !linkOriginIsFenced(thread.linkOrigin)) &&
    isListedThreadLineage(thread.lineage) &&
    !isOrchestratorThreadId(thread.id)
  );
}

export function buildOrchestratorMenuItems(
  state: OrchestratorMenuState | null | undefined,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<OrchestratorMenuId>> {
  return [
    ...(state?.canAdd
      ? [
          {
            id: "orchestrator-add" as const,
            label: resolve(msg("Add to orchestrator")),
            icon: "network",
          },
        ]
      : []),
    ...(state?.canRemove
      ? [
          {
            id: "orchestrator-remove" as const,
            label: resolve(msg("Remove from orchestrator")),
            icon: "network",
          },
        ]
      : []),
  ];
}
