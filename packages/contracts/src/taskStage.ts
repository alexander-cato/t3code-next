import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Where a task is in its lifecycle, in order. Keys stay stable under any label a project gives
 * them: clients derive `queued`, `review` and `done` from facts, so they must mean the same
 * everywhere.
 */
export const WELL_KNOWN_TASK_STAGE_KEYS = [
  "queued",
  "planning",
  "building",
  "testing",
  "review",
  "done",
  "released",
] as const;
export type WellKnownTaskStageKey = (typeof WELL_KNOWN_TASK_STAGE_KEYS)[number];

export const isWellKnownTaskStageKey = (key: string): key is WellKnownTaskStageKey =>
  (WELL_KNOWN_TASK_STAGE_KEYS as ReadonlyArray<string>).includes(key);

export const TaskStageKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
).annotate({ description: "A stage key: lowercase letters, digits and dashes." });
export type TaskStageKey = typeof TaskStageKey.Type;

export const TaskStage = Schema.Struct({
  key: TaskStageKey,
  /** Absent: the built-in name of a well-known stage. Custom stages always carry one. */
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(40))),
  hidden: Schema.optionalKey(Schema.Boolean),
});
export type TaskStage = typeof TaskStage.Type;

export const TASK_STAGES_MAX = 16;

/** The stage list in order. Empty means the built-in stages. */
export const TaskStages = Schema.Array(TaskStage).check(Schema.isMaxLength(TASK_STAGES_MAX));
export type TaskStages = typeof TaskStages.Type;
