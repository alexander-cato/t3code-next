import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";

import { serverEnvironment } from "../../state/server";

/** Each project's stages in order, hidden ones included, with every well-known stage present. */
export function useTaskStagesOf(environmentId: EnvironmentId) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return (projectId: ProjectId) =>
    resolveTaskStages(
      resolveProjectSettings(settings ?? DEFAULT_SERVER_SETTINGS, projectId).settings.taskStages,
    );
}
