import { createFileRoute } from "@tanstack/react-router";

import { McpConnectorsSettings } from "../components/settings/McpConnectorsSettings";

function SettingsConnectorsRoute() {
  return <McpConnectorsSettings />;
}

export const Route = createFileRoute("/_chat/settings/connectors")({
  component: SettingsConnectorsRoute,
});
