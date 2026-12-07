import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { ScheduledTasksSettings } from "../components/settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { validateSettingsScopeSearch } from "../components/settings/settingsScope";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";

function ScheduledTasksPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const gt = useGT();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{gt("Scheduled tasks")}</h1>
        </WorkspacePageHeader>
        <SettingsScopeProvider
          search={search}
          onChange={(next) => void navigate({ search: next, resetScroll: false })}
        >
          <ScheduledTasksSettings />
        </SettingsScopeProvider>
      </div>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/scheduled-tasks")({
  validateSearch: validateSettingsScopeSearch,
  component: ScheduledTasksPage,
});
