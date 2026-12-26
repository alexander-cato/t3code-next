import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { BellDotIcon } from "lucide-react";

import { shortcutLabelForCommand } from "../../keybindings";
import { openDecisionInbox } from "../../state/questionInbox";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useSidebarNeedsYouCount } from "../inbox/useNeedsYouInbox";

/** Opens the inbox of everything waiting on the user. Hidden while nothing waits. */
export function SidebarNeedsYou() {
  const gt = useGT();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { needsYouCount: count, updates } = useSidebarNeedsYouCount();
  if (count === 0 && updates === 0) return null;
  return (
    <button
      type="button"
      data-sidebar-needs-you
      onClick={openDecisionInbox}
      className="mt-1.5 flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-(--sidebar-row-content-inset) text-start text-xs font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <BellDotIcon className={count ? "size-3.5 shrink-0 text-warning" : "size-3.5 shrink-0"} />
      <span className="min-w-0 flex-1 truncate">
        {count ? gt({ context: "list of threads waiting on the user" })`Needs you` : gt`Updates`} ·{" "}
        {count || updates}
      </span>
      <span className="font-normal text-sidebar-muted-foreground">
        {shortcutLabelForCommand(keybindings, "workspace.decisions")}
      </span>
    </button>
  );
}
