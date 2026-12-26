import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { getMessages, msg, plural, part } from "gt-react";

import { reportProjectFailure } from "../hooks/useProjectGroupUpdate";
import {
  addHistoryImportTotals,
  describeHistoryImport,
  EMPTY_HISTORY_IMPORT_TOTALS,
  importAgentSessionHistoryPages,
} from "../lib/agentSessionHistoryImport";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { agentSessionImport } from "../state/agentSessions";
import { useServerConfigs } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { toastManager } from "./ui/toast";

type HistoryImportGroup = Pick<SidebarProjectSnapshot, "displayName" | "memberProjects">;

/**
 * Imports every Codex, Claude, and Pi session of a project's checkouts, from every account
 * configured on each machine, archived ones included, one server page at a time.
 */
export function useAgentHistoryImport() {
  const serverConfigs = useServerConfigs();
  const importThreads = useAtomCommand(agentSessionImport, { reportFailure: false });

  const importableMembers = (group: HistoryImportGroup) =>
    group.memberProjects.filter(
      (member) =>
        serverConfigs.get(member.environmentId)?.environment.capabilities
          .agentSessionHistoryImport === true &&
        readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
    );

  const importHistory = async (group: HistoryImportGroup) => {
    const members = importableMembers(group);
    if (members.length === 0) return;
    const m = await getMessages();
    const failureTitle = m(msg("Could not import history"));
    const toastId = toastManager.add({
      type: "loading",
      title: m(msg`Importing history for ${{ project: group.displayName }}`),
    });
    let totals = EMPTY_HISTORY_IMPORT_TOTALS;
    for (const member of members) {
      const before = totals;
      const memberTotals = await importAgentSessionHistoryPages(
        async () => {
          const result = await importThreads({
            environmentId: member.environmentId,
            input: {
              projectId: member.id,
              expectedWorkspaceRoot: member.workspaceRoot,
              history: "all",
            },
          });
          if (result._tag === "Success") return result.value;
          reportProjectFailure(failureTitle, result, m);
          return null;
        },
        (progress) =>
          toastManager.update(toastId, {
            description: m(
              msg`${plural({ count: before.importedCount + progress.importedCount }, { one: part`Imported ${{ count: before.importedCount + progress.importedCount }} thread so far.`, other: part`Imported ${{ count: before.importedCount + progress.importedCount }} threads so far.` })}`,
            ),
          }),
      );
      totals = addHistoryImportTotals(totals, memberTotals);
    }
    const summary = describeHistoryImport(totals, m);
    if (summary === null) {
      toastManager.close(toastId);
      return;
    }
    toastManager.update(toastId, { ...summary, timeout: 8_000 });
  };

  return {
    canImport: (group: HistoryImportGroup) => importableMembers(group).length > 0,
    importHistory,
  };
}
