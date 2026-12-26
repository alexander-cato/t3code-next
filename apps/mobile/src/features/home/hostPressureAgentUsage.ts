import type { HostPressureAgent, HostPressureProcess } from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { part, plural, type useGT } from "gt-react-native";

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: ReturnType<typeof useGT>,
  agent: HostPressureAgent | HostPressureProcess,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes ?? 0)
    : gt`${plural(
        { count: agent.cpuCores },
        {
          one: part`${{ count: agent.cpuCores }} core`,
          other: part`${{ count: agent.cpuCores }} cores`,
        },
      )}`;
}
