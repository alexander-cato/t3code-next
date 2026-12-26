import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { orchestratorEnvironment } from "../../state/orchestrators";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function useThreadOwnership(ref: ScopedThreadRef | null) {
  const owner = useAtomValue(orchestratorEnvironment.arrangementAtom, (arrangement) =>
    ref === null ? null : (arrangement.ownedThreadTitleByKey.get(threadKey(ref)) ?? null),
  );
  return useOrchestratorOwnership(owner);
}

export function useOrchestratorOwnership(owner: string | null) {
  const gt = useGT();
  if (owner === null) return null;
  const orchestrator = owner.trim() || gt`Orchestrator`;
  return { name: orchestrator, label: gt`Owned by ${{ orchestrator }}` };
}

export function OrchestratorOwnershipMark({
  ownership,
  announce = true,
}: {
  readonly ownership: NonNullable<ReturnType<typeof useOrchestratorOwnership>>;
  readonly announce?: boolean;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          data-slot="orchestrator-ownership"
          className="inline-flex shrink-0 items-center gap-1"
        />
      }
      label={ownership.label}
    >
      <span
        aria-hidden
        className="grid size-4 shrink-0 place-items-center rounded-sm bg-primary/10 text-primary"
      >
        <NetworkIcon className="size-3" />
      </span>
      <span
        aria-hidden
        className="hidden max-w-28 truncate text-2xs text-muted-foreground in-[:focus-visible]:block in-data-highlighted:block"
      >
        {ownership.name}
      </span>
      {announce ? <span className="sr-only">{ownership.label}</span> : null}
    </SharedTooltipTrigger>
  );
}
