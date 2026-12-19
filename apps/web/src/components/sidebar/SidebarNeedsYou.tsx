import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  delegatedWorkerAttentionByParent,
  delegatedWorkerAttentionTitle,
} from "@t3tools/client-runtime/state/delegated-worker-attention";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages, plural, part } from "gt-react";
import { BellDotIcon, ChevronDownIcon } from "lucide-react";

import { openDecisionInbox, questionInbox } from "../../state/questionInbox";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  NEEDS_YOU_REASON_LABELS,
  needsYouRequestCount,
  nextNeedsYou,
  rankNeedsYou,
} from "../../needsYou";
import {
  useDelegatedUnderParent,
  useHiddenThreadKeys,
  useQuietThreadShells,
  useQuietThreadShell,
} from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { jumpToNextNeedsYou, openNeedsYouEntry } from "../../workspaceActions";
import { useSnoozeWakeClock } from "../Sidebar.logic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Button } from "../ui/button";
import { InboxAnswers } from "../orchestrator/NextActions";
import { useState } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";

function EntryAnswers({ threadRef }: { threadRef: ScopedThreadRef }) {
  const thread = useQuietThreadShell(threadRef);
  return thread ? <InboxAnswers thread={thread} /> : null;
}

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
  const pending = useAtomValue(questionInbox.count);
  const [open, setOpen] = useState(false);
  const decisionsShortcut = shortcutLabelForCommand(keybindings, "workspace.decisions");
  if (queue.length === 0 && !pending) return null;
  const count = needsYouRequestCount(queue);
  const jumpShortcut = shortcutLabelForCommand(keybindings, "thread.nextNeedsYou");
  const canJump = nextNeedsYou(queue, routeThreadKey) !== null;
  return (
    <>
      {pending > 0 && (
        <button
          type="button"
          onClick={openDecisionInbox}
          className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-(--sidebar-row-content-inset) text-xs hover:bg-sidebar-row-hover"
        >
          <BellDotIcon className="size-3.5 text-warning" />
          {gt`Decisions`} · {pending}
          <span className="ms-auto text-sidebar-muted-foreground">{decisionsShortcut}</span>
        </button>
      )}
      {queue.length > 0 && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                data-sidebar-needs-you
                className="mt-1.5 flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-(--sidebar-row-content-inset) text-left text-xs font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <BellDotIcon className="size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 flex-1 truncate">
              {gt`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`}
            </span>
            <ChevronDownIcon className="size-3 shrink-0 text-sidebar-muted-foreground" />
          </PopoverTrigger>
          <PopoverPopup side="bottom" align="start" width="lg" padding="compact">
            <div className="grid max-h-[65dvh] gap-1 overflow-y-auto overscroll-contain">
              <Button
                size="sm"
                variant="ghost"
                disabled={!canJump}
                onClick={() => {
                  setOpen(false);
                  jumpToNextNeedsYou(router);
                }}
              >
                {gt`Jump to the next one`} {jumpShortcut}
              </Button>
              <h2 className="px-2 text-xs text-muted-foreground">{gt({
                context: "list of threads waiting on the user",
              })`Needs you`}</h2>
              {queue.map((entry) => (
                <div key={entry.key} className="min-w-0 border-t border-border/60 py-1">
                  <button
                    type="button"
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm hover:bg-muted"
                    aria-current={entry.key === routeThreadKey ? "page" : undefined}
                    onClick={() => {
                      setOpen(false);
                      openNeedsYouEntry(router, entry);
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {entry.reason === "worker" && entry.worker
                        ? delegatedWorkerAttentionTitle(entry.worker.reason, messages)
                        : messages(NEEDS_YOU_REASON_LABELS[entry.reason])}
                    </span>
                  </button>
                  {entry.reason === "input" || entry.reason === "approval" ? (
                    <EntryAnswers threadRef={entry.ref} />
                  ) : null}
                </div>
              ))}
            </div>
          </PopoverPopup>
        </Popover>
      )}
    </>
  );
}
