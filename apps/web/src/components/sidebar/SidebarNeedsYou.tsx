import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { orchestratorNeedsYouRequestCount } from "@t3tools/client-runtime/orchestrator-presentation";
import {
  delegatedWorkerAttentionByParent,
  delegatedWorkerAttentionTitle,
} from "@t3tools/client-runtime/state/delegated-worker-attention";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages, plural, part } from "gt-react";
import { BellDotIcon, ChevronDownIcon } from "lucide-react";

import { shortcutLabelForCommand } from "../../keybindings";
import { NEEDS_YOU_REASON_LABELS, nextNeedsYou, rankNeedsYou } from "../../needsYou";
import {
  useDelegatedUnderParent,
  useHiddenThreadKeys,
  useQuietThreadShells,
} from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { jumpToNextNeedsYou, openNeedsYouEntry } from "../../workspaceActions";
import { useSnoozeWakeClock } from "../Sidebar.logic";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";

/**
 * Ranked threads waiting on the user, reused by both the inline needs-you menu and the Inbox rail badge.
 */
export function useNeedsYouQueue() {
  const shells = useQuietThreadShells();
  const hidden = useHiddenThreadKeys();
  const delegatedUnderParent = useDelegatedUnderParent();
  const clockMs = useSnoozeWakeClock(shells);
  return rankNeedsYou(
    shells.filter((shell) => !hidden.has(threadKey(scopeThreadRef(shell.environmentId, shell.id)))),
    {
      now: new Date(clockMs).toISOString(),
      delegatedUnderParent,
      workerAttention: delegatedWorkerAttentionByParent(shells),
    },
  );
}

/**
 * The threads waiting on the user, most urgent first: approvals, questions, guest requests,
 * stuck delegated workers (shown on their parent), ready plans, then failures. Hidden while
 * nothing waits.
 */
export function SidebarNeedsYou({ routeThreadKey }: { readonly routeThreadKey: string | null }) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const queue = useNeedsYouQueue();
  if (queue.length === 0) return null;
  const count = orchestratorNeedsYouRequestCount(queue);
  const jumpShortcut = shortcutLabelForCommand(keybindings, "thread.nextNeedsYou");
  const canJump = nextNeedsYou(queue, routeThreadKey) !== null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            data-sidebar-needs-you
            className="mt-1 flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-ring/70 focus-visible:ring-inset focus-visible:outline-none"
          />
        }
      >
        <BellDotIcon className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0 flex-1 truncate">
          {gt`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`}
        </span>
        <ChevronDownIcon className="size-3 shrink-0 text-sidebar-muted-foreground" />
      </MenuTrigger>
      <MenuPopup side="bottom" align="start" className="min-w-64">
        <MenuItem disabled={!canJump} onClick={() => jumpToNextNeedsYou(router)}>
          {gt`Jump to the next one`}
          {jumpShortcut ? <MenuShortcut>{jumpShortcut}</MenuShortcut> : null}
        </MenuItem>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>
            {gt({ context: "list of threads waiting on the user" })`Needs you`}
          </MenuGroupLabel>
          {queue.map((entry) => (
            <MenuItem
              key={entry.key}
              aria-current={entry.key === routeThreadKey ? "page" : undefined}
              onClick={() => openNeedsYouEntry(router, entry)}
            >
              <span className="min-w-0 max-w-56 truncate">{entry.title}</span>
              <MenuItemDetail>
                {entry.reason === "worker" && entry.worker
                  ? delegatedWorkerAttentionTitle(entry.worker.reason, messages)
                  : messages(NEEDS_YOU_REASON_LABELS[entry.reason])}
              </MenuItemDetail>
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
