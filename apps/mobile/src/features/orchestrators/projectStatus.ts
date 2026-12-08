import {
  orchestratorAgentState,
  type ProjectStanding,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";

export const ORCHESTRATOR_SYMBOL =
  "point.3.connected.trianglepath.dotted" as const satisfies AppSymbolName;

/** What a project's open chats are doing, from most to least pressing for the user. */
export const PROJECT_CHAT_STATES = ["needs-you", "failed", "working", "idle"] as const;
export type ProjectChatState = (typeof PROJECT_CHAT_STATES)[number];

export const PROJECT_CHAT_STATE_COPY: Record<
  ProjectChatState,
  {
    readonly label: string;
    readonly count: (count: number) => string;
    readonly icon: AppSymbolName;
    readonly className: string;
  }
> = {
  "needs-you": {
    label: msg("Needs you", { $context: "state of a project's chats" }),
    count: (count) =>
      msg("{count, plural, one {{count} needs you} other {{count} need you}}", { count }),
    icon: "questionmark.bubble",
    className: "text-warning-foreground",
  },
  failed: {
    label: msg("Failed", { $context: "state of a project's chats" }),
    count: (count) =>
      msg("{count} failed", { count, $context: "how many of a project's chats failed" }),
    icon: "exclamationmark.circle",
    className: "text-danger-foreground",
  },
  working: {
    label: msg("Working", { $context: "state of a project's chats" }),
    count: (count) =>
      msg("{count} working", { count, $context: "how many of a project's chats are working" }),
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
  },
  idle: {
    label: msg("To check", { $context: "a project's finished chats that are still open" }),
    count: (count) =>
      msg("{count} to check", {
        count,
        $context: "how many of a project's finished chats are still open",
      }),
    icon: "bubble.left",
    className: "text-foreground-muted",
  },
};

export interface ProjectStatus {
  readonly state: ProjectChatState | null;
  readonly count: number;
}

/**
 * The one status a project's row shows. The orchestrator's own chat is not in the standing, but it
 * is only listed here, so its own question, failure or run counts too.
 */
export function projectStatus(
  standing: ProjectStanding | undefined,
  orchestrator: EnvironmentThreadShell | undefined,
): ProjectStatus {
  const own = orchestrator && orchestratorAgentState({ settled: false }, orchestrator);
  for (const state of PROJECT_CHAT_STATES) {
    const count =
      (standing?.chats[state].length ?? 0) + (own === state && state !== "idle" ? 1 : 0);
    if (count > 0) return { state, count };
  }
  return { state: null, count: 0 };
}
