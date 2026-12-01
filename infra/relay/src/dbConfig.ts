import * as Config from "effect/Config";
import * as Schema from "effect/Schema";

export const externalHyperdriveIdConfig = Config.option(
  Config.schema(
    Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{32}$/iu))),
    "RELAY_HYPERDRIVE_ID",
  ),
);

export type RelayDatabaseMode = "shared-database" | "stage-branch";

export function relayDatabaseMode(stage: string): RelayDatabaseMode {
  return stage === "prod" ? "shared-database" : "stage-branch";
}
