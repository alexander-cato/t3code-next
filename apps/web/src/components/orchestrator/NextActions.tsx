import { useAtomValue } from "@effect/atom-react";
import { orchestratorCatchUpLabel } from "@t3tools/client-runtime/orchestrator-presentation";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  isOrchestratorThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { useOrchestratorArrangement } from "../../state/orchestrators";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function NextActions({
  threadRef,
  previousVisit,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly previousVisit: string | null | undefined;
}) {
  const gt = useGT();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const decisions = pending?.userInputs.filter((request) => request.decisionCard);
  const isHost = isOrchestratorThreadId(threadRef.threadId);
  if (!isHost && !decisions?.length) return null;
  const title = gt`Next actions`;
  return (
    <section
      aria-label={title}
      className="chat-composer-lane scrollbar-gutter-both max-h-[38dvh] shrink-0 overflow-y-auto bg-workspace"
    >
      <div className="mx-auto w-full max-w-(--chat-content-max-width) space-y-2">
        {isHost ? <CatchUp threadRef={threadRef} previousVisit={previousVisit} /> : null}
        {decisions?.length ? (
          <div className="space-y-2 border-border/60 border-b py-2">
            <h2 className="font-medium text-foreground text-xs">{title}</h2>
            {decisions.map((request) => (
              <Decision
                key={request.requestId}
                threadRef={threadRef}
                request={request}
                canOperate={canOperate}
              />
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function CatchUp({
  threadRef,
  previousVisit,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly previousVisit: string | null | undefined;
}) {
  const host = useQuietThreadShell(threadRef);
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { ownerByThreadKey } = useOrchestratorArrangement();
  const messages = useMessages();
  const label =
    host && orchestratorCatchUpLabel(host, threads, ownerByThreadKey, previousVisit, messages);
  return label ? <p className="pt-2 text-muted-foreground text-xs">{label}</p> : null;
}

function Decision({
  threadRef,
  request,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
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
  if (!question || !card) return null;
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
  const disabled = sending || !canOperate;
  return (
    <article className="space-y-2 rounded-md border border-border bg-card p-2.5">
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-medium text-sm">{question.question}</h3>
        <Button size="xs" variant="ghost-muted" disabled={disabled} onClick={() => void send()}>
          {gt`Dismiss`}
        </Button>
      </div>
      {card.links?.length ? (
        <div className="flex flex-wrap gap-x-3 text-xs">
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
      <div className="flex flex-wrap gap-1.5">
        {question.options.map(({ label }) => (
          <Button
            key={label}
            variant={label === card.recommended ? "warning-outline" : "outline"}
            size="sm"
            disabled={disabled}
            onClick={() => void send(label)}
          >
            {label === card.recommended ? gt`${{ option: label }} (recommended)` : label}
          </Button>
        ))}
        <Button
          variant="ghost-muted"
          size="sm"
          disabled={disabled}
          onClick={() => setCustom(custom === null ? "" : null)}
        >
          {gt`Other…`}
        </Button>
      </div>
      {custom !== null ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (custom.trim()) void send(custom.trim());
          }}
        >
          <Input
            aria-label={gt`Custom answer`}
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            disabled={disabled || !custom.trim()}
          >{gt`Send answer`}</Button>
        </form>
      ) : null}
    </article>
  );
}
