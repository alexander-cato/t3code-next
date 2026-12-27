import type { WindowContextRecord } from "@t3tools/contracts/composerContext";
import { AppWindowIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for a mentioned Mac window. The name says nothing about whether it is shared. */
export function WindowContextChip(props: {
  record: Pick<WindowContextRecord, "app" | "title" | "label">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const { app, label, title } = props.record;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="window"
          tabIndex={0}
          aria-label={gt`Window, ${{ label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          <AppWindowIcon />
          <ContextChipLabel className="max-w-[24em]">{label}</ContextChipLabel>
        </ContextChip>
      }
      label={title ? gt`Window in ${{ app }}: ${{ title }}` : gt`Window in ${{ app }}`}
    />
  );
}
