import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ORCHESTRATOR_MAX_AGENT_LIMIT } from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useId } from "react";

import { setOrchestratorAgentLimit, setOrchestratorAgents } from "../../orchestratorActions";
import { orchestratorEnvironment, useOrchestrator } from "../../state/orchestrators";
import { useEnvironmentShellStatus } from "../../state/shell";
import { Button } from "../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { WorkDependencies } from "./OrchestratorWork";
import { RelativeTime } from "./OrchestratorChats";

/** How many agents work at once, and the launches waiting for one of them to finish. */
export function OrchestratorQueue({
  threadRef,
  limitOnly,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly limitOnly?: boolean;
}) {
  const gt = useGT();
  const id = useId();
  const orchestrator = useOrchestrator(threadRef);
  const { environmentId } = threadRef;
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canSetLimit =
    useAtomValue(orchestratorEnvironment.setAgentLimit.permissionAtom(environmentId)) && live;
  const canRemove =
    useAtomValue(orchestratorEnvironment.setAgent.permissionAtom(environmentId)) && live;
  const limit = orchestrator?.agentLimit;
  // Older servers have no queue.
  if (limit === undefined) return null;
  const queue = orchestrator?.queue ?? [];

  return (
    <section className="grid gap-1.5 border-border/60 border-b p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <label htmlFor={id} className="text-muted-foreground text-xs">
          <T>Agents at once</T>
        </label>
        {canSetLimit ? (
          <NumberField
            key={limit}
            id={id}
            size="sm"
            className="w-32 shrink-0"
            min={1}
            max={ORCHESTRATOR_MAX_AGENT_LIMIT}
            step={1}
            defaultValue={limit}
            onValueCommitted={(value) => {
              if (value !== null && Number.isInteger(value) && value !== limit) {
                void setOrchestratorAgentLimit(threadRef, value);
              }
            }}
          >
            <NumberFieldGroup>
              <NumberFieldDecrement aria-label={gt`Fewer agents at once`} />
              <NumberFieldInput />
              <NumberFieldIncrement aria-label={gt`More agents at once`} />
            </NumberFieldGroup>
          </NumberField>
        ) : (
          <span id={id} className="text-sm tabular-nums">
            {limit}
          </span>
        )}
      </div>
      {!limitOnly && queue.length > 0 ? (
        <div className="grid gap-1">
          <h3 className="flex h-6 items-center gap-1.5 px-1 font-medium text-muted-foreground text-xs">
            <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden />
            <span>{gt({ context: "launches waiting for a free agent slot" })`Queued`}</span>
            <span className="font-normal tabular-nums">{queue.length}</span>
          </h3>
          <ul className="grid gap-1">
            {queue.map((entry) => (
              <li
                key={entry.threadId}
                className="group/queued flex min-w-0 flex-wrap items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent/35"
              >
                <span dir="auto" className="min-w-0 flex-1 truncate text-sm">
                  {entry.title}
                </span>
                <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                  <RelativeTime at={entry.queuedAt} />
                </span>
                {canRemove ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Remove ${{ title: entry.title }} from the queue`}
                        onClick={() =>
                          void setOrchestratorAgents([
                            {
                              ref: scopeThreadRef(environmentId, entry.threadId),
                              orchestratorThreadId: null,
                              queuedOnly: true,
                            },
                          ])
                        }
                      />
                    }
                    label={gt`Remove from queue`}
                  >
                    <XIcon aria-hidden />
                  </SharedTooltipTrigger>
                ) : null}
                {entry.task?.dependsOn?.length ? (
                  <div className="min-w-0 basis-full">
                    <WorkDependencies
                      hostRef={threadRef}
                      environmentId={environmentId}
                      threadId={entry.threadId}
                      task={entry.task}
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
