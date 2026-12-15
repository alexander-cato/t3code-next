import {
  projectRowStatus,
  type ProjectStanding,
  type ProjectWait,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { msg, part, plural, type Msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";

export const ORCHESTRATOR_SYMBOL =
  "point.3.connected.trianglepath.dotted" as const satisfies AppSymbolName;

/** What a project's open chats are doing, from most to least pressing for the user. */
export const PROJECT_CHAT_STATES = ["needs-you", "failed", "working", "idle"] as const;
export type ProjectChatState = (typeof PROJECT_CHAT_STATES)[number];

export const PROJECT_CHAT_STATE_COPY: Record<
  ProjectChatState,
  {
    readonly label: string | Msg;
    readonly count: (count: number) => string | Msg;
    readonly icon: AppSymbolName;
    readonly className: string;
  }
> = {
  "needs-you": {
    label: msg({ context: "state of a project's chats" })`Needs you`,
    count: (count) =>
      msg`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`,
    icon: "questionmark.bubble",
    className: "text-warning-foreground",
  },
  failed: {
    label: msg({ context: "state of a project's chats" })`Failed`,
    count: (count) => msg({ context: "how many of a project's chats failed" })`${{ count }} failed`,
    icon: "exclamationmark.circle",
    className: "text-danger-foreground",
  },
  working: {
    label: msg({ context: "state of a project's chats" })`Working`,
    count: (count) =>
      msg({ context: "how many of a project's chats are working" })`${{ count }} working`,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
  },
  idle: {
    label: msg("Idle"),
    count: (count) => msg`${{ count }} open`,
    icon: "bubble.left",
    className: "text-foreground-muted",
  },
};

export interface ProjectStatus {
  readonly state: Exclude<ProjectChatState, "idle"> | "waiting" | "inbox" | null;
  readonly preview?: string;
  readonly completedAt?: string;
  readonly activeAt?: string;
  readonly count: number;
  /** Set while the project only waits, on CI, a pull request or another agent. */
  readonly wait: ProjectWait | null;
}

/**
 * The one status a project's row shows. The orchestrator's own chat is not in the standing, but it
 * is only listed here, so its own question, failure, run or unread turn counts too.
 */
export function projectStatus(
  standing: ProjectStanding | undefined,
  orchestrator: EnvironmentThreadShell | undefined,
  viewer: { readonly canWriteSourceControl: boolean; readonly nextWakeAt?: string | undefined },
): ProjectStatus {
  const status = projectRowStatus(
    standing,
    orchestrator ? { shell: orchestrator, unread: hasUnseenCompletion(orchestrator) } : null,
    viewer,
  );
  if (status === null || status.kind === "quiet")
    return { state: null, count: 0, wait: null, ...(status ? { activeAt: status.activeAt } : {}) };
  if (status.kind === "inbox")
    return {
      state: "inbox",
      count: 1,
      wait: null,
      preview: status.preview,
      completedAt: status.completedAt,
    };
  return {
    state: status.kind,
    count: status.count,
    wait: status.kind === "waiting" ? status.wait : null,
  };
}
