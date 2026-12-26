import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadMessagePinRole } from "@t3tools/contracts/threadNotes";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { PinIcon, PinOffIcon } from "lucide-react";

import {
  pinnedMessageIdsAtom,
  threadNotesEnvironment,
  threadNotesSupportedAtom,
} from "~/state/threadNotes";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { pinExcerptOf } from "./threadNotes.logic";

interface MessagePinButtonProps {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly role: ThreadMessagePinRole;
  readonly text: string;
}

/** Pins a message to the thread's Notes tab, or unpins it. Hidden where the server keeps no pins. */
export function MessagePinButton(props: MessagePinButtonProps) {
  const supported = useAtomValue(threadNotesSupportedAtom(props.threadRef.environmentId));
  return supported ? <SupportedMessagePinButton {...props} /> : null;
}

function SupportedMessagePinButton({ threadRef, messageId, role, text }: MessagePinButtonProps) {
  const gt = useGT();
  const pinnedIds = useAtomValue(pinnedMessageIdsAtom(scopedThreadKey(threadRef)));
  const pinned = pinnedIds.split("\n").includes(messageId);
  const pin = useAtomCommand(threadNotesEnvironment.pin, "thread message pin");
  const unpin = useAtomCommand(threadNotesEnvironment.unpin, "thread message unpin");
  const label = pinned ? gt`Unpin message` : gt`Pin message to Notes`;
  const toggle = () => {
    const input = { threadId: threadRef.threadId, messageId };
    void (pinned
      ? unpin({ environmentId: threadRef.environmentId, input })
      : pin({
          environmentId: threadRef.environmentId,
          input: { ...input, role, excerpt: pinExcerptOf(text) },
        }));
  };
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={label}
          aria-pressed={pinned}
          onClick={toggle}
        />
      }
      label={label}
    >
      {pinned ? <PinOffIcon className="size-3" /> : <PinIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}
