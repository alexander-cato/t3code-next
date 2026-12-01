import { createFileRoute } from "@tanstack/react-router";

import { ComputerUseSettings } from "../components/settings/ComputerUseSettings";

function SettingsComputerUseRoute() {
  return <ComputerUseSettings />;
}

export const Route = createFileRoute("/_chat/settings/computer-use")({
  component: SettingsComputerUseRoute,
});
