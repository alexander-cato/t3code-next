import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ClientSettings } from "@t3tools/contracts/settings";

import { persistClientSettingsUpdate } from "./hooks/useSettings";

export function projectGroupNotificationsMuted(
  settings: ClientSettings,
  projects: readonly ScopedProjectRef[],
) {
  return (
    projects.length > 0 &&
    projects.every((project) =>
      settings.notificationMutedProjectKeys.includes(scopedProjectKey(project)),
    )
  );
}

export function setProjectGroupNotificationsMuted(
  projects: readonly ScopedProjectRef[],
  muted: boolean,
) {
  return persistClientSettingsUpdate((settings) => {
    const keys = new Set(settings.notificationMutedProjectKeys);
    for (const project of projects) {
      const key = scopedProjectKey(project);
      if (muted) keys.add(key);
      else keys.delete(key);
    }
    return { ...settings, notificationMutedProjectKeys: [...keys] };
  });
}
