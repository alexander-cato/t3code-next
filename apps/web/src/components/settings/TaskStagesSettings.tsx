import { taskStageName } from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isWellKnownTaskStageKey,
  TASK_STAGES_MAX,
  type TaskStage,
  type TaskStageKey,
} from "@t3tools/contracts/taskStage";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import { useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** A key agents can type, from the name the stage was added with. Later renames keep it. */
function newStageKey(name: string, taken: ReadonlyArray<TaskStage>): TaskStageKey {
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^[^a-z]+|-+$/g, "")
      .slice(0, 28) || "stage";
  let key = base;
  for (let n = 2; taken.some((stage) => stage.key === key); n++) key = `${base}-${n}`;
  return key;
}

export function TaskStagesSettings() {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["taskStages"]);
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const [newName, setNewName] = useState("");
  const stages = resolveTaskStages(settings.taskStages);

  const save = (next: ReadonlyArray<TaskStage>) => updateSettings({ taskStages: [...next] });
  const change = (key: string, update: (stage: TaskStage) => TaskStage | null) =>
    save(stages.flatMap((stage) => (stage.key === key ? (update(stage) ?? []) : [stage])));
  const move = (index: number, by: -1 | 1) => {
    const next = [...stages];
    const [stage] = next.splice(index, 1);
    next.splice(index + by, 0, stage!);
    save(next);
  };
  const add = () => {
    const label = newName.trim();
    if (label === "") return;
    // New stages land before review, where extra checks usually sit.
    const at = stages.findIndex((stage) => stage.key === "review");
    const next = [...stages];
    next.splice(at, 0, { key: newStageKey(label, stages), label });
    save(next);
    setNewName("");
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["taskStages"]}
      {...searchableSetting("task-stages")}
      description={gt`Where each agent's task stands, shown beside it. An open or merged pull request sets its stage, and agents report the rest. Rename, hide, or add stages for a project.`}
      resetAction={
        mixed || settings.taskStages.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Reset task stages to default`}
            onClick={() => updateSettings({ taskStages: [] })}
          />
        ) : null
      }
    >
      <ol key={scopeKey} className="mt-3 flex max-w-2xl flex-col gap-1.5 pb-2">
        {stages.map((stage, index) => {
          const builtIn = isWellKnownTaskStageKey(stage.key);
          const name = taskStageName(stage, messages);
          return (
            <li key={stage.key} className="flex items-center gap-2">
              <span className="w-5 shrink-0 text-end text-muted-foreground text-xs tabular-nums">
                {index + 1}
              </span>
              <Input
                key={`${stage.key}:${stage.label ?? ""}`}
                size="sm"
                className="min-w-0 flex-1"
                aria-label={gt`Name of stage ${{ name }}`}
                defaultValue={stage.label ?? ""}
                placeholder={builtIn ? taskStageName({ key: stage.key }, messages) : undefined}
                maxLength={40}
                onBlur={(event) => {
                  const label = event.target.value.trim();
                  if (label === (stage.label ?? "")) return;
                  if (label === "" && !builtIn) {
                    event.target.value = stage.label ?? "";
                    return;
                  }
                  change(stage.key, ({ label: _label, ...rest }) =>
                    label === "" ? rest : { ...rest, label },
                  );
                }}
              />
              {builtIn ? (
                <Switch
                  size="sm"
                  checked={stage.hidden !== true}
                  aria-label={gt`Show ${{ name }}`}
                  onCheckedChange={(shown) =>
                    change(stage.key, ({ hidden: _hidden, ...rest }) =>
                      shown ? rest : { ...rest, hidden: true },
                    )
                  }
                />
              ) : (
                <span className="flex shrink-0 items-center">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Move ${{ name }} earlier`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon aria-hidden />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Move ${{ name }} later`}
                    disabled={index === stages.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon aria-hidden />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Remove ${{ name }}`}
                    onClick={() => change(stage.key, () => null)}
                  >
                    <Trash2Icon aria-hidden />
                  </Button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <form
        className="flex max-w-2xl items-center gap-2 pb-3.5 ps-7"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <Input
          size="sm"
          className="min-w-0 flex-1"
          aria-label={gt`New stage name`}
          placeholder={gt`Add a stage, such as Design review`}
          maxLength={40}
          value={newName}
          disabled={stages.length >= TASK_STAGES_MAX}
          onChange={(event) => setNewName(event.target.value)}
        />
        <Button
          type="submit"
          size="xs"
          variant="outline"
          disabled={newName.trim() === "" || stages.length >= TASK_STAGES_MAX}
        >
          <PlusIcon aria-hidden />
          {gt`Add`}
        </Button>
      </form>
    </SettingsRow>
  );
}
