import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";

import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    source: Schema.Literals(["registry", "local"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("registry")),
      Schema.annotateKey({
        title: "ACP source",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "registry", label: "ACP Registry" },
            { value: "local", label: "Local command" },
          ],
        },
      }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Registry agent ID",
        description: "Agent identifier from the official ACP Registry, for example 'devin'.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Executable override",
        description:
          "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
        providerSettingsForm: { placeholder: "Registry default", clearWhenEmpty: "omit" },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
        providerSettingsForm: { placeholder: "auto", clearWhenEmpty: "omit" },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["source", "agentId", "commandPath", "authMethodId"],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;

function launchesCommand(settings: AcpRegistrySettings, name: RegExp): boolean {
  return settings.source === "local" && name.test(settings.commandPath.split(/[\\/]/).pop() ?? "");
}

/** Local installs launch the `copilot` binary directly with no registry id. */
export function isCopilotAgent(settings: AcpRegistrySettings): boolean {
  return settings.source === "registry"
    ? settings.agentId === "github-copilot-cli"
    : launchesCommand(settings, /^copilot(\.exe|\.cmd)?$/i);
}

/** The agents whose usage CCode reads although they run through this driver. */
export function acpRegistryUsageAgent(
  settings: AcpRegistrySettings,
): "devin" | "copilot" | undefined {
  if (isCopilotAgent(settings)) return "copilot";
  const isDevin =
    settings.source === "registry"
      ? settings.agentId === "devin"
      : launchesCommand(settings, /^devin(\.exe|\.cmd)?$/i);
  return isDevin ? "devin" : undefined;
}

const decodeAcpRegistrySettings = Schema.decodeUnknownOption(AcpRegistrySettings);

/** Whose usage an instance spends: its own driver, or the agent its ACP Registry entry runs. */
export function usageDriverForInstance(
  instance: Pick<ProviderInstanceConfig, "driver" | "config">,
): ProviderDriverKind {
  if (instance.driver !== "acpRegistry") return instance.driver;
  const agent = decodeAcpRegistrySettings(instance.config ?? {}).pipe(
    Option.map(acpRegistryUsageAgent),
    Option.getOrUndefined,
  );
  return agent === undefined ? instance.driver : ProviderDriverKind.make(agent);
}

/** Usage access is given to an agent, so an entry that switches agents has to ask again. */
export function withoutTransferredUsageAccess(
  previous: ProviderInstanceConfig,
  next: ProviderInstanceConfig,
): ProviderInstanceConfig {
  if (
    previous.usageAccess === undefined ||
    usageDriverForInstance(previous) === usageDriverForInstance(next)
  ) {
    return next;
  }
  const { usageAccess: _previousAnswer, ...rest } = next;
  return rest;
}
