import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { SIDE_CHAT_IDLE_EXPIRY_OPTIONS, sideChatIdleExpiryLabel } from "./sideChatSettings.logic";

/** The environment's side chat model and idle expiry, beside where side chats open. */
export function SideChatSettingsRows() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { target, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const supported =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (environment) => environment.serverConfig?.environment.capabilities.threadNotes === true,
    );
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const defaultSelection = resolveDefaultModelSettingsPresentation(
    { entries, providers, settings, projectId: null },
    m,
  ).selection;
  const mixedModel = useScopedSettingsMixed(["sideChatModelSelection"]);
  const mixedExpiry = useScopedSettingsMixed(["sideChatIdleExpiryMinutes"]);
  const selection = settings.sideChatModelSelection ?? defaultSelection;
  const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  if (!supported) return null;

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["sideChatModelSelection"]}
        mixed={mixedModel}
        {...searchableSetting("side-chat-model")}
        description={gt(
          "The model new side chats start with. Without one, a side chat uses the model of the chat it opens from.",
        )}
        resetAction={
          mixedModel || settings.sideChatModelSelection !== null ? (
            <SettingResetButton
              ariaLabel={gt("Reset side chat model to default")}
              onClick={() => updateSettings({ sideChatModelSelection: null })}
            />
          ) : null
        }
        control={
          selection ? (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={representative?.environmentId ?? null}
                activeInstanceId={selection.instanceId}
                model={selection.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={modelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt("Side chat model")}
                {...(mixedModel
                  ? { triggerLabel: gt("Mixed", { $context: "values differ across targets" }) }
                  : settings.sideChatModelSelection === null
                    ? { triggerLabel: gt("Same as the chat") }
                    : {})}
                getModelDisabledReason={modelDisabledReason}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = modelDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt("Side chat model not saved"),
                      description: reason,
                    });
                    return;
                  }
                  updateSettings({
                    sideChatModelSelection: pickModelSelection(
                      mixedModel ? null : settings.sideChatModelSelection,
                      instanceId,
                      model,
                    ),
                  });
                }}
              />
              {settings.sideChatModelSelection !== null && entry && !mixedModel ? (
                <TraitsPicker
                  provider={entry.driverKind}
                  models={entry.models}
                  model={selection.model}
                  modelOptions={selection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    updateSettings({
                      sideChatModelSelection: createModelSelection(
                        selection.instanceId,
                        selection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              <T>No providers available</T>
            </span>
          )
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["sideChatIdleExpiryMinutes"]}
        mixed={mixedExpiry}
        {...searchableSetting("side-chat-idle-expiry")}
        description={gt(
          "Archive side chats that sit idle this long. Restore one from Archived threads.",
        )}
        resetAction={
          mixedExpiry || settings.sideChatIdleExpiryMinutes !== null ? (
            <SettingResetButton
              ariaLabel={gt("Reset side chat expiry to default")}
              onClick={() => updateSettings({ sideChatIdleExpiryMinutes: null })}
            />
          ) : null
        }
        control={
          <Select
            value={mixedExpiry ? null : String(settings.sideChatIdleExpiryMinutes ?? "never")}
            onValueChange={(value) => {
              if (value === null) return;
              updateSettings({
                sideChatIdleExpiryMinutes: value === "never" ? null : Number(value),
              });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label={gt("Archive idle side chats after")}
            >
              <SelectValue>
                {(value: string | null) =>
                  value === null
                    ? gt("Mixed", { $context: "values differ across targets" })
                    : sideChatIdleExpiryLabel(value === "never" ? null : Number(value), m)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {SIDE_CHAT_IDLE_EXPIRY_OPTIONS.map((minutes) => (
                <SelectItem
                  key={minutes ?? "never"}
                  hideIndicator
                  value={String(minutes ?? "never")}
                >
                  {sideChatIdleExpiryLabel(minutes, m)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
