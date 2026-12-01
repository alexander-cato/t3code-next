import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { MouseEvent as ReactMouseEvent } from "react";

import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { closeWorkspaceTab, navigateToThreadKey } from "../../workspaceActions";
import { useWorkspaceLayoutStore } from "../../workspaceLayoutStore";
import { PanelTabCloseButton } from "../ui/panel-tab-close-button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadActivityDot } from "./ThreadActivityDot";
import { useOpenableThreadKeys } from "./useOpenableThreadKeys";

/**
 * Open threads as tabs under the chat header, each with its activity dot. Hidden until a second
 * tab is opened ("Open in new tab", or a thread dropped on the chat's top edge); the routed thread is
 * the current tab and navigating moves inside it.
 */
export function ThreadTabStrip({ activeThreadKey }: { readonly activeThreadKey: string | null }) {
  const gt = useGT();
  const router = useRouter();
  const tabs = useOpenableThreadKeys(useWorkspaceLayoutStore((state) => state.tabs));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  if (tabs.length < 2) return null;
  const nextLabel = shortcutLabelForCommand(keybindings, "workspace.nextTab");
  return (
    <nav
      aria-label={gt("Open threads")}
      data-thread-tab-strip
      className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-2 [scrollbar-width:none]"
    >
      {tabs.map((key) => (
        <ThreadTab
          key={key}
          threadKey={key}
          active={key === activeThreadKey}
          nextShortcutLabel={nextLabel}
          onSelect={() => navigateToThreadKey(router, key)}
          onClose={() => closeWorkspaceTab(router, key)}
        />
      ))}
    </nav>
  );
}

function ThreadTab(props: {
  readonly threadKey: string;
  readonly active: boolean;
  readonly nextShortcutLabel: string | null;
  readonly onSelect: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(parseScopedThreadKey(props.threadKey));
  if (shell === null) return null;
  const title = shell.title.trim() || gt("Untitled thread");
  const onAuxClick = (event: ReactMouseEvent) => {
    if (event.button !== 1) return;
    event.preventDefault();
    props.onClose();
  };
  return (
    <div
      data-thread-tab={scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id })}
      className={cn(
        "group/tab flex h-6 max-w-48 shrink-0 items-center gap-1 rounded-md pr-1.5 pl-2 text-xs",
        props.active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
      onMouseDown={(event) => {
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={onAuxClick}
    >
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            className="flex min-w-0 cursor-pointer items-center"
            aria-current={props.active ? "page" : undefined}
            onClick={props.onSelect}
          >
            <span className="truncate">{title}</span>
          </button>
        }
        label={
          props.active && props.nextShortcutLabel
            ? gt("{title} ({shortcut} for the next tab)", {
                title,
                shortcut: props.nextShortcutLabel,
              })
            : title
        }
      />
      <PanelTabCloseButton label={gt("Close tab {title}", { title })} onClick={props.onClose}>
        <ThreadActivityDot thread={shell} />
      </PanelTabCloseButton>
    </div>
  );
}
