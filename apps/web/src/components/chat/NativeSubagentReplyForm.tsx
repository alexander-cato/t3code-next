import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  formatNativeSubagentMessageStatus,
  type NativeSubagentReply,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MessageId,
  NATIVE_SUBAGENT_MESSAGE_MAX_LENGTH,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { m } from "~/i18n/messages";
import { cn, newMessageId } from "~/lib/utils";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button, InlineButton } from "../ui/button";
import { Textarea } from "../ui/textarea";

/**
 * Sends a reply to a running provider-native subagent and shows only what the server reports
 * about the newest one. A finished child keeps its last status but takes no new text.
 */
export function NativeSubagentReplyForm(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reply: NativeSubagentReply;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const send = useOrchestrationCommand(threadEnvironment.sendNativeSubagentMessage, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const { canSend, latest } = props.reply;
  const text = draft.trim();
  const tooLong = text.length > NATIVE_SUBAGENT_MESSAGE_MAX_LENGTH;
  const sendDisabled = !canSend || !props.canOperate || sending || text.length === 0 || tooLong;

  const submit = async (value: string, messageId: MessageId) => {
    setSending(true);
    setSendError(null);
    const result = await send({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, messageId, text: value },
    });
    setSending(false);
    if (result._tag === "Success") {
      setDraft((current) => (current.trim() === value ? "" : current));
    } else if (!isAtomCommandInterrupted(result)) {
      setSendError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt("Could not send the message to the subagent."),
      );
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!sendDisabled) void submit(text, newMessageId());
  };

  const status =
    sendError ??
    (sending
      ? gt("Sending…")
      : latest === null
        ? null
        : formatNativeSubagentMessageStatus(latest, messages));
  const failed = sendError !== null || (!sending && latest?.status === "failed");

  return (
    <div className="flex flex-col gap-1.5 px-2 pb-2">
      {status === null ? null : (
        <p
          role="status"
          className={cn(
            "min-w-0 px-3 text-xs wrap-anywhere",
            failed ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {status}
          {failed && latest !== null && canSend && sendError === null && draft.length === 0 ? (
            <>
              {" "}
              <InlineButton touchTarget="padded" onClick={() => setDraft(latest.text)}>
                {gt("Edit and resend")}
              </InlineButton>
            </>
          ) : null}
        </p>
      )}
      {canSend && !props.canOperate ? (
        <p className="px-3 text-xs text-muted-foreground">
          {gt("This connection cannot message subagents.")}
        </p>
      ) : null}
      {canSend && props.canOperate ? (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!sendDisabled) void submit(text, newMessageId());
          }}
        >
          <Textarea
            size="sm"
            rows={1}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            aria-invalid={tooLong || undefined}
            aria-label={gt("Message the subagent")}
            placeholder={gt("Message the subagent")}
          />
          <Button
            type="submit"
            size="icon-sm"
            disabled={sendDisabled}
            aria-label={gt("Send to subagent")}
          >
            <ArrowUpIcon />
          </Button>
        </form>
      ) : null}
      {canSend && props.canOperate ? (
        <p className="px-3 text-xs text-muted-foreground">
          {gt(
            "If this subagent finishes before it reads your message, Claude resumes the same subagent to answer it.",
          )}
        </p>
      ) : null}
    </div>
  );
}
