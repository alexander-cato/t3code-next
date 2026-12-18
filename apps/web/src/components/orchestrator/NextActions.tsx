import { useAtomValue } from "@effect/atom-react";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { restoreComposerActivityFocusOnRemoval } from "../chat/ComposerActivity";
import { ComposerBanner } from "../chat/ComposerBanner";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function NextActions({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const decisions = pending?.userInputs.filter(
    (request) => request.decisionCard && request.questions.length,
  );
  const [selected, setSelected] = useState<ThreadPendingUserInput["requestId"] | null>(null);
  if (!decisions?.length) return null;
  const index = Math.max(
    0,
    decisions.findIndex((item) => item.requestId === selected),
  );
  const current = decisions[index]!;
  const move = (delta: number) =>
    setSelected(decisions[(index + delta + decisions.length) % decisions.length]!.requestId);
  return (
    <ComposerBanner.Attachment data-orchestrator-decision>
      <ComposerBanner.Root density="spacious">
        <section
          aria-label={gt`Next actions`}
          className="max-h-[33dvh] overflow-y-auto overscroll-y-contain"
        >
          <div className="flex items-start justify-between gap-2">
            <h2
              aria-live="polite"
              className="min-w-0 wrap-anywhere text-lg font-semibold leading-snug text-foreground"
            >
              {current.questions[0]?.question}
            </h2>
            {decisions.length > 1 ? (
              <div
                ref={restoreComposerActivityFocusOnRemoval}
                className="flex shrink-0 items-center gap-0.5 text-xs tabular-nums text-muted-foreground"
              >
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Previous question`}
                  onClick={() => move(-1)}
                >
                  <ChevronLeftIcon aria-hidden className="rtl:rotate-180" />
                </Button>
                <span>
                  {index + 1} / {decisions.length}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Next question`}
                  onClick={() => move(1)}
                >
                  <ChevronRightIcon aria-hidden className="rtl:rotate-180" />
                </Button>
              </div>
            ) : null}
          </div>
          {decisions.map((request) => (
            <Decision
              key={request.requestId}
              active={current === request}
              threadRef={threadRef}
              request={request}
              canOperate={canOperate}
            />
          ))}
        </section>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function Decision({
  active,
  threadRef,
  request,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly active: boolean;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [custom, setCustom] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput);
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput);
  const question = request.questions[0];
  const card = request.decisionCard;
  if (!active || !question || !card) return null;
  const target = {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, requestId: request.requestId },
  };
  const send = async (answer?: string) => {
    if (!canOperate || sending) return;
    setSending(true);
    const result =
      answer === undefined
        ? await dismiss(target)
        : await respond({
            ...target,
            input: { ...target.input, answers: { [question.id]: answer } },
          });
    if (result._tag === "Failure") setSending(false);
  };
  // Native disabling blurs the submitting button before delayed removal can restore focus.
  const pendingProps = {
    "aria-disabled": sending || undefined,
    tabIndex: sending ? -1 : undefined,
  };
  return (
    <div data-decision-answers ref={restoreComposerActivityFocusOnRemoval} className="space-y-2.5">
      {card.links?.length ? (
        <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
          {card.links.map((link) => (
            <ChatMarkdown
              key={link.url}
              inline
              parseRawHtml={false}
              text={`[${link.label.replace(/[[\]\\]/g, "\\$&")}](<${link.url.replace(/[<>]/g, encodeURIComponent)}>)`}
              cwd={undefined}
              threadRef={threadRef}
            />
          ))}
        </div>
      ) : null}
      <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-1.5">
        {question.options.map(({ label }) => (
          <Button
            key={label}
            variant={label === card.recommended ? "default" : "ghost"}
            size="sm-multiline"
            className="max-w-full"
            aria-label={
              label === card.recommended ? gt`${{ option: label }} (recommended)` : undefined
            }
            {...pendingProps}
            disabled={!canOperate}
            onClick={() => void send(label)}
          >
            <span className="wrap-anywhere">{label}</span>
          </Button>
        ))}
        <div className="flex items-center">
          <Button
            variant="ghost"
            size="sm"
            disabled={!canOperate || sending}
            aria-expanded={custom !== null}
            onClick={() => setCustom(custom === null ? "" : null)}
          >
            {gt`Other…`}
          </Button>
          <SharedTooltipTrigger
            label={gt`Dismiss`}
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Dismiss`}
                {...pendingProps}
                disabled={!canOperate}
                onClick={() => void send()}
              />
            }
          >
            <XIcon aria-hidden />
          </SharedTooltipTrigger>
        </div>
      </div>
      {custom !== null ? (
        <form
          className="flex w-full min-w-0 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (custom.trim()) void send(custom.trim());
          }}
        >
          <Input
            aria-label={gt`Custom answer`}
            readOnly={sending}
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
          />
          <Button
            type="submit"
            size="xs"
            {...pendingProps}
            disabled={!canOperate || !custom.trim()}
          >{gt`Send answer`}</Button>
        </form>
      ) : null}
    </div>
  );
}
