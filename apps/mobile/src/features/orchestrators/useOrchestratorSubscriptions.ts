import { useAtomValue } from "@effect/atom-react";
import {
  orchestratorSubscriptions,
  type EnvironmentOrchestrator,
} from "@t3tools/client-runtime/orchestrator-presentation";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

/** What wakes an orchestrator or its agents without a message from the user. */
export function useOrchestratorSubscriptions(orchestrator: EnvironmentOrchestrator) {
  const { environmentId, threadId } = orchestrator;
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const shellById = new Map(
    shells.flatMap((shell) =>
      shell.environmentId === environmentId ? [[shell.id, shell] as const] : [],
    ),
  );
  return {
    subscriptions: orchestratorSubscriptions({
      orchestratorThreadId: threadId,
      tasks: tasks.data?.tasks ?? [],
      threads: [threadId, ...orchestrator.agents.map((agent) => agent.threadId)].flatMap((id) => {
        const shell = shellById.get(id);
        return shell === undefined ? [] : [shell];
      }),
    }),
    tasksError: tasks.data === null ? tasks.error : null,
    timeZone: tasks.data?.timeZone,
  };
}
