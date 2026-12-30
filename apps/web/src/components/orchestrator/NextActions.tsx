import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, orchestratorRequestRowsAtom } from "../../state/threads";
import { questionKey } from "@t3tools/client-runtime/state/question-inbox";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import { questionEmphasis } from "@t3tools/client-runtime/project-work";
import { questionAttachmentDraftId } from "../../questionAttachments";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironment } from "../../state/environments";
import { usePendingUserInputDraft } from "../chat/usePendingThreadRequests";
import { questionInbox } from "../../state/questionInbox";
import { Kbd } from "../ui/kbd";
import { restoreComposerActivityFocusOnRemoval } from "../chat/ComposerActivity";
import { InboxAccessRequest } from "../chat/ChildThreadApprovals";
import { ComposerBanner } from "../chat/ComposerBanner";
import ChatMarkdown, { type MarkdownPreviewHost } from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function NextActions({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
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
          <QuestionAnswer
            key={current.requestId}
            threadRef={threadRef}
            request={current}
            composer
          />
        </section>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function AnswerAttachments({ target }: { target: ReturnType<typeof questionAttachmentDraftId> }) {
  const names = useComposerDraftStore((state) => {
    const draft = state.getComposerDraft(target);
    return draft ? [...draft.images, ...draft.files].map((item) => item.name).join(" · ") : "";
  });
  return names ? (
    <div dir="auto" className="wrap-anywhere text-xs text-muted-foreground">
      {names}
    </div>
  ) : null;
}

export function QuestionAnswer({
  threadRef,
  request,
  composer = false,
  shortcuts = false,
  inboxPreview,
  work = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly composer?: boolean;
  readonly shortcuts?: boolean;
  readonly inboxPreview?: MarkdownPreviewHost;
  /** In a Work list: the asking sentence stands out, and a reply opens on request. */
  readonly work?: boolean;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const live = useAtomValue(environmentThreadDetails.statusAtom(threadRef)) === "live";
  const state = useAtomValue(questionInbox.answerAtom(questionKey(threadRef, request)));
  const environment = useEnvironment(threadRef.environmentId);
  const { activePendingDraftAnswers } = usePendingUserInputDraft({
    environmentId: threadRef.environmentId,
    activeThreadId: threadRef.threadId,
    activePendingUserInput: request,
    supportsQuestionAttachments: environment?.serverConfig != null,
  });
  const action = questionInbox.actions(threadRef, request, state, activePendingDraftAnswers);
  const [replying, setReplying] = useState<string | null>(null);
  const sending = state.status === "sending";
  const disabled = !canOperate || !live || request.responseCapability === "not_resumable";
  const pendingProps = {
    "aria-disabled": sending || undefined,
    tabIndex: sending ? -1 : undefined,
  };
  const card = request.decisionCard;
  return (
    <div
      data-decision-answers
      ref={composer ? restoreComposerActivityFocusOnRemoval : undefined}
      className="grid min-w-0 gap-2"
      onKeyDown={(event) => {
        if (event.repeat && event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement))
          event.preventDefault();
      }}
    >
      {request.questions.map((question) => {
        const draft = action.drafts[question.id];
        const custom = draft?.customAnswer ?? "";
        const header = !card && question.header !== question.question ? question.header : "";
        const replyLabel = work ? gt`Your reply` : gt`Custom answer`;
        const inputProps = {
          autoFocus: replying === question.id,
          "aria-label": [header, replyLabel].filter(Boolean).join(" · "),
          placeholder: replyLabel,
          readOnly: sending || disabled,
          value: custom,
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
            action.edit(question, event.target.value),
        };
        const showInput =
          !(composer || work) ||
          replying === question.id ||
          custom.length > 0 ||
          (draft?.attachmentCount ?? 0) > 0;
        const asked = work ? questionEmphasis(question.question) : null;
        return (
          <div key={question.id} className="grid min-w-0 gap-2">
            {header && (
              <div dir="auto" className="wrap-anywhere text-xs text-muted-foreground">
                {header}
              </div>
            )}
            {asked ? (
              <p dir="auto" className="wrap-anywhere whitespace-pre-line text-muted-foreground">
                {asked.before}
                <strong className="font-medium text-foreground">{asked.ask}</strong>
                {asked.after}
              </p>
            ) : !composer ? (
              <div dir="auto" className="wrap-anywhere text-sm font-medium">
                {question.question}
              </div>
            ) : null}
            {card?.links?.length ? (
              <div
                data-decision-links
                className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground"
              >
                {card.links.map((link) => (
                  <ChatMarkdown
                    key={link.url}
                    inline
                    parseRawHtml={false}
                    text={`[${link.label.replace(/[[\]\\]/g, "\\$&")}](<${link.url.replace(/[<>]/g, encodeURIComponent)}>)`}
                    cwd={undefined}
                    environmentId={threadRef.environmentId}
                    threadRef={inboxPreview ? undefined : threadRef}
                    projectId={inboxPreview?.projectId}
                    previewHost={inboxPreview}
                  />
                ))}
              </div>
            ) : null}
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {question.options.map(({ label, value = label, description, preview }, index) => {
                const selected = isPendingUserInputOptionSelected(question, draft, value);
                const recommended = label === card?.recommended;
                const shortcut = shortcuts && action.direct && index < 9 ? index + 1 : undefined;
                return (
                  <Button
                    key={value}
                    size="sm-multiline"
                    className="max-w-full"
                    variant={
                      work
                        ? selected
                          ? "default"
                          : "secondary"
                        : recommended || selected
                          ? "default"
                          : "outline"
                    }
                    aria-pressed={action.direct ? undefined : selected}
                    data-answer-shortcut={shortcut}
                    {...pendingProps}
                    disabled={disabled}
                    onClick={(event) => void action.choose(question, value, event.detail !== 0)}
                  >
                    {shortcut && <Kbd>{shortcut}</Kbd>}
                    <span className="min-w-0 wrap-anywhere" dir="auto">
                      {recommended && !work ? gt`${{ option: label }} (recommended)` : label}
                      {recommended && work ? (
                        <>
                          {" "}
                          <span className="ms-1 text-xs font-normal opacity-72">{gt`Recommended`}</span>
                        </>
                      ) : null}
                      {description && description !== label && (
                        <span className="block text-xs font-normal">{description}</span>
                      )}
                      {preview && (
                        <span className="block whitespace-pre-wrap text-xs font-normal">
                          {preview}
                        </span>
                      )}
                    </span>
                  </Button>
                );
              })}
              {!showInput && question.allowCustomAnswer !== false && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled || sending}
                  onClick={() => setReplying(question.id)}
                >
                  {work ? gt`Write a reply` : gt`Other…`}
                </Button>
              )}
              {request.dismissible && request.questions.length === 1 && (
                <SharedTooltipTrigger
                  label={gt`Dismiss`}
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Dismiss`}
                      {...pendingProps}
                      disabled={disabled}
                      onClick={(event) => void action.dismiss(event.detail !== 0)}
                    />
                  }
                >
                  <XIcon aria-hidden />
                </SharedTooltipTrigger>
              )}
            </div>
            <AnswerAttachments
              target={questionAttachmentDraftId(
                threadRef.environmentId,
                threadRef.threadId,
                request.requestId,
                question.id,
              )}
            />
            {showInput && question.allowCustomAnswer !== false && (
              <div className="flex min-w-0 items-center gap-2">
                {question.initialAnswer !== undefined ? (
                  <Textarea {...inputProps} rows={3} />
                ) : (
                  <Input
                    {...inputProps}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                      event.preventDefault();
                      if (!event.repeat && request.questions.length === 1 && action.canSendCustom)
                        void action.send(false);
                    }}
                  />
                )}
                {action.direct && (
                  <Button
                    size="xs"
                    {...pendingProps}
                    disabled={disabled || !action.canSendCustom}
                    onClick={(event) => void action.send(event.detail !== 0)}
                  >
                    {work ? gt({ context: "verb, sends a reply" })`Send` : gt`Send answer`}
                  </Button>
                )}
              </div>
            )}
          </div>
        );
      })}
      {!action.direct && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            {...pendingProps}
            disabled={disabled || !action.answers}
            onClick={(event) => void action.send(event.detail !== 0)}
          >{gt`Submit answers`}</Button>
          {request.dismissible && request.questions.length > 1 && (
            <Button
              variant="ghost"
              size="sm"
              {...pendingProps}
              disabled={disabled}
              onClick={(event) => void action.dismiss(event.detail !== 0)}
            >{gt`Dismiss`}</Button>
          )}
        </div>
      )}
      {state.status === "failed" && (
        <p role="alert" className="text-xs text-destructive">{gt`Failed to submit user input.`}</p>
      )}
    </div>
  );
}

export function InboxAnswers({ thread }: { thread: EnvironmentThreadShell }) {
  const rows = useAtomValue(orchestratorRequestRowsAtom(thread));
  return rows.map(({ source, questions, approvals }) => {
    const ref = scopeThreadRef(source.environmentId, source.id);
    return [
      ...approvals
        .filter((approval) => approval.accessRequest)
        .map((approval) => (
          <div key={questionKey(ref, approval)} className="min-w-0 px-2 pb-3">
            <InboxAccessRequest
              entry={{ thread: ref, title: source.title, approval }}
              heading={source.id !== thread.id}
            />
          </div>
        )),
      ...questions.map((request) => (
        <div key={questionKey(ref, request)} className="px-2 pb-3">
          {source.id !== thread.id && (
            <p className="text-xs text-muted-foreground">{source.title}</p>
          )}
          <QuestionAnswer threadRef={ref} request={request} />
        </div>
      )),
    ];
  });
}
