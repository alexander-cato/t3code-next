import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/** Orchestrator and settings show on the highlighted row; the pin keeps the far-right column. */
export function ProjectRowActions(props: {
  readonly orchestrator?: ReactNode;
  readonly orchestratorPersistent?: boolean;
  readonly settings?: ReactNode;
  readonly pin?: ReactNode;
}) {
  return (
    <span className="ml-auto flex shrink-0 items-center pointer-coarse:gap-1">
      {props.orchestrator ? (
        <span
          className={cn(
            "flex",
            !props.orchestratorPersistent &&
              "pointer-fine:invisible pointer-fine:in-data-highlighted:visible",
          )}
        >
          {props.orchestrator}
        </span>
      ) : null}
      {props.settings ? (
        <span className="flex pointer-fine:invisible pointer-fine:in-data-highlighted:visible">
          {props.settings}
        </span>
      ) : null}
      {props.pin ?? <span className="size-7 sm:size-6" />}
    </span>
  );
}
