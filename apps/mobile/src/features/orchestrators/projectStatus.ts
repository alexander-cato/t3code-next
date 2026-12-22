import {
  projectRowStatus,
  type ProjectStanding,
  type ProjectWait,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, part, plural, type Msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";

export const ORCHESTRATOR_SYMBOL =
  "point.3.connected.trianglepath.dotted" as const satisfies AppSymbolName;

/** What a project's open chats are doing, from most to least pressing for the user. */
type ProjectChatState = "needs-you" | "failed" | "working";

export const PROJECT_CHAT_STATE_COPY: Record<
  ProjectChatState,
  {
    readonly count: (count: number) => string | Msg;
    readonly className: string;
  }
> = {
  "needs-you": {
    count: (count) =>
      msg`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`,
    className: "text-warning-foreground",
  },
  failed: {
    count: (count) => msg({ context: "how many of a project's chats failed" })`${{ count }} failed`,
    className: "text-danger-foreground",
  },
  working: {
    count: (count) =>
      msg({ context: "how many of a project's chats are working" })`${{ count }} working`,
    className: "text-adaptive-sky-600-400",
  },
};

export interface ProjectStatus {
  readonly threads?: readonly Pick<EnvironmentThreadShell, "id" | "title" | "environmentId">[];
  readonly state: ProjectChatState | "waiting" | null;
  readonly activeAt?: string;
  readonly count: number;
  /** Set while the project only waits, on CI, a pull request or another agent. */
  readonly wait: ProjectWait | null;
}

/**
 * The one status a project's row shows. The orchestrator's own chat is not in the standing, but it
 * is only listed here, so its own question, failure or run counts too.
 */
export function projectStatus(
  standing: ProjectStanding | undefined,
  orchestrator: EnvironmentThreadShell | undefined,
  viewer: { readonly canWriteSourceControl: boolean; readonly nextWakeAt?: string | undefined },
): ProjectStatus {
  const status = projectRowStatus(standing, orchestrator ? { shell: orchestrator } : null, viewer);
  if (status === null || status.kind === "quiet")
    return { state: null, count: 0, wait: null, ...(status ? { activeAt: status.activeAt } : {}) };
  return {
    state: status.kind,
    ...(status.kind === "working" && status.threads ? { threads: status.threads } : {}),
    count: status.count,
    wait: status.kind === "waiting" ? status.wait : null,
  };
}
