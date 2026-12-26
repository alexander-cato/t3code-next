import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";

export interface EnvironmentSectionsInput {
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly cloudEnvironments: ReadonlyArray<RelayClientEnvironmentRecord> | null;
}

export interface EnvironmentSections {
  readonly localEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly connectedCloudEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly availableCloudEnvironments: ReadonlyArray<RelayClientEnvironmentRecord>;
}

/**
 * A relay-listed environment this device can still add. A pinned TLS environment is enrolled
 * through its own route, not a relay one, so saving it by any route takes it off the list.
 */
export function isAvailableRelayEnvironment(
  environment: Pick<RelayClientEnvironmentRecord, "environmentId" | "transport">,
  connectedEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isRelayManaged: boolean;
  }>,
): boolean {
  return !connectedEnvironments.some(
    (saved) =>
      saved.environmentId === environment.environmentId &&
      (saved.isRelayManaged || environment.transport === "pinned_tls"),
  );
}

export function splitEnvironmentSections(input: EnvironmentSectionsInput): EnvironmentSections {
  return {
    localEnvironments: input.connectedEnvironments.filter(
      (environment) => !environment.isRelayManaged,
    ),
    connectedCloudEnvironments: input.connectedEnvironments.filter(
      (environment) => environment.isRelayManaged,
    ),
    availableCloudEnvironments: (input.cloudEnvironments ?? []).filter((environment) =>
      isAvailableRelayEnvironment(environment, input.connectedEnvironments),
    ),
  };
}
