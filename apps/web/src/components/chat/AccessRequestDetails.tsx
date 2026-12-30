import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import {
  ACCESS_REQUEST_DETAILS,
  ACCESS_REQUEST_LABEL,
  ACCESS_REVIEW_GUARD_MS,
  accessRequestLayout,
  accessRequestView,
  copyAccessValueLabel,
  type AccessRequestRow,
  type AccessRequestView,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { textDirection } from "@t3tools/shared/textDirection";
import { useMessages } from "gt-react";
import { ArrowRightIcon, ShieldIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { questionInbox } from "../../state/questionInbox";
import { useEnvironmentScopes } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { MessageCopyButton } from "./MessageCopyButton";

const unavailable = Atom.make("cached" as const);

interface AccessRequestProps {
  threadRef: ScopedThreadRef | null;
  canOperate: boolean;
  approval: ThreadPendingApproval;
  disabled: boolean;
  onRespond: ((decision: ProviderApprovalDecision) => Promise<unknown>) | undefined;
  error?: string | null;
  placement: "timeline" | "child" | "work" | "inbox";
  inboxHeader?: ReactNode;
}

export function AccessRequestDetails(props: AccessRequestProps) {
  const { threadRef, approval, placement, onRespond } = props;
  const m = useMessages();
  const status = useAtomValue(
    threadRef ? environmentThreadDetails.statusAtom(threadRef) : unavailable,
  );
  const canAllow = useEnvironmentScopes(
    threadRef?.environmentId ?? null,
    approval.accessRequest?.scopes,
  );
  const view = accessRequestView(
    approval,
    {
      canOperate: props.canOperate && !!threadRef && !!onRespond,
      canAllow,
      live: status === "live",
    },
    m,
  )!;
  const scopeId = useId();
  const [wide, setWide] = useState(false);
  const tall = useMediaQuery("(min-height: 680px)");
  const measure = (node: HTMLDivElement | null) => {
    if (!node || placement === "child" || placement === "inbox") return;
    return observeResize(node, ([entry]) => setWide((entry?.contentRect.width ?? 0) >= 460));
  };
  const layout = accessRequestLayout(
    view,
    placement === "inbox" ? "reader" : wide && tall ? "inline" : "compact",
  );
  const [reviewReadyAt, setReviewReadyAt] = useState<number | null>(null);
  const readerReady = useDeadlinePassed(reviewReadyAt);
  const [mountedAt] = useState(() => Date.now());
  const ready = useDeadlinePassed(mountedAt + ACCESS_REVIEW_GUARD_MS);
  const title = (
    <span className="flex min-w-0 items-start gap-2">
      <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
      <span className="min-w-0 wrap-anywhere">{view.question}</span>
    </span>
  );
  const readerTitle = useRef<HTMLDivElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const reviewing = useRef(false);
  const inFlight = useRef(false);
  const actions = (reader: boolean) => {
    const { options, reviewLabel } = reader ? accessRequestLayout(view, "reader") : layout;
    const disabled = props.disabled || view.disabled || !(reader ? readerReady : ready);
    return (
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        {onRespond &&
          approval.responseCapability === "live" &&
          options.map((option) => (
            <Button
              key={option.decision}
              size="multiline"
              variant={option.decision === "accept" ? "default" : "outline"}
              disabled={disabled}
              aria-describedby={reader ? `${scopeId}-reader` : scopeId}
              onKeyDown={(event) => {
                if (event.repeat || event.nativeEvent.isComposing) event.preventDefault();
              }}
              onClick={(event) => {
                if (
                  disabled ||
                  reader !== reviewing.current ||
                  event.detail > 1 ||
                  inFlight.current
                )
                  return;
                if (
                  !threadRef ||
                  !questionInbox.beginAccessDecision(
                    threadRef,
                    approval,
                    option.decision,
                    event.detail !== 0,
                  )
                )
                  return;
                inFlight.current = true;
                void onRespond(option.decision).finally(() => {
                  inFlight.current = false;
                });
              }}
            >
              {option.label}
            </Button>
          ))}
        {reviewLabel && (
          <Button
            size="multiline"
            ref={reviewButton}
            aria-haspopup="dialog"
            onKeyDown={(event) => {
              if (event.repeat || event.nativeEvent.isComposing) event.preventDefault();
            }}
            onClick={() => {
              reviewing.current = true;
              setReviewReadyAt(Date.now() + ACCESS_REVIEW_GUARD_MS);
            }}
          >
            {reviewLabel}
            <ArrowRightIcon aria-hidden />
          </Button>
        )}
      </div>
    );
  };
  const footer = (reader: boolean) => (
    <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 flex-1 basis-52 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
        <p id={reader ? `${scopeId}-reader` : scopeId}>{view.note}</p>
        {props.error && (
          <p role="alert" className="text-destructive-foreground">
            {props.error}
          </p>
        )}
      </div>
      {actions(reader)}
    </div>
  );
  const content = (
    <div
      ref={measure}
      data-approval-detail="access-request"
      className="flex min-w-0 flex-col gap-3 text-sm text-foreground"
    >
      <h3 className="text-base font-semibold leading-5">{title}</h3>
      <AccessContents view={view} rows={layout.rows} preview={layout.reviewLabel !== null} />
    </div>
  );
  if (placement === "inbox") {
    return (
      <>
        <DialogPanel>
          {props.inboxHeader}
          {content}
        </DialogPanel>
        <DialogFooter>{footer(false)}</DialogFooter>
      </>
    );
  }
  return (
    <div role="group" aria-label={m(ACCESS_REQUEST_LABEL)} className="flex min-w-0 flex-col gap-3">
      {content}
      <div className="border-t border-border/70 pt-3">{footer(false)}</div>
      <Dialog
        open={reviewReadyAt !== null}
        disablePointerDismissal={!readerReady}
        onOpenChange={(open) => {
          if (!open) {
            reviewing.current = false;
            setReviewReadyAt(null);
          }
        }}
      >
        <DialogPopup
          className="max-w-2xl"
          initialFocus={readerTitle}
          finalFocus={reviewButton}
          onKeyDown={(event) => {
            if (/^[jk1-9]$/i.test(event.key)) event.stopPropagation();
          }}
        >
          <DialogHeader>
            <div ref={readerTitle} tabIndex={-1} className="pe-7 outline-none">
              <DialogTitle>{title}</DialogTitle>
            </div>
          </DialogHeader>
          <DialogPanel>
            <AccessContents view={view} rows={view.rows} preview={false} />
          </DialogPanel>
          <DialogFooter>{footer(true)}</DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

function AccessContents({
  view,
  rows,
  preview,
}: {
  view: AccessRequestView;
  rows: ReadonlyArray<AccessRequestRow>;
  preview: boolean;
}) {
  const m = useMessages();
  return (
    <div className="grid min-w-0 gap-2.5 text-sm text-foreground">
      {rows.map((row, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- same-named scripts and attachments keep server order
        <AccessValue key={index} row={row} preview={preview} />
      ))}
      {!preview &&
        view.context.map((line, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- immutable context lines can be identical
          <p key={index} className="text-muted-foreground whitespace-pre-wrap wrap-anywhere">
            {line}
          </p>
        ))}
      {!preview && view.details.length > 0 && (
        <details className="min-w-0">
          <summary className="w-fit cursor-pointer rounded-xs text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:py-2">
            {m(ACCESS_REQUEST_DETAILS)}
          </summary>
          <div className="mt-1 grid min-w-0 gap-1">
            {view.details.map((row, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a field may be repeated
              <AccessValue key={index} row={row} preview={false} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function AccessValue({ row, preview }: { row: AccessRequestRow; preview: boolean }) {
  const m = useMessages();
  if (row.kind === "target") {
    return (
      <p className="min-w-0 wrap-anywhere">
        <span className="me-1 text-muted-foreground">{row.label}</span>{" "}
        <bdi dir={textDirection(row.text)} className="font-medium whitespace-pre-wrap select-text!">
          {row.text}
        </bdi>
      </p>
    );
  }
  if (row.kind === "access") {
    return (
      <p className="-mt-1.5 text-xs leading-relaxed text-warning-foreground wrap-anywhere">
        {row.text}
      </p>
    );
  }
  return (
    <div className={cn("min-w-0", row.kind === "message" && "my-1 border-s-2 border-border ps-3")}>
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 font-medium whitespace-pre-wrap wrap-anywhere">
          {row.label}
          {row.name !== undefined && (
            <>
              {" "}
              <bdi className="ms-1 text-foreground whitespace-pre-wrap select-text!">
                {row.name}
              </bdi>
            </>
          )}
        </span>
        {!preview && row.raw !== "" && (
          <MessageCopyButton
            text={row.raw}
            label={m(copyAccessValueLabel(row.label))}
            size="icon-xs"
            variant="ghost"
          />
        )}
      </div>
      {!preview && row.copyHint && (
        <p className="text-xs text-warning-foreground wrap-anywhere">{row.copyHint}</p>
      )}
      {row.kind === "code" ? (
        <code
          dir="ltr"
          className="block font-mono text-xs leading-5 whitespace-pre-wrap select-text! wrap-anywhere"
        >
          {row.text}
        </code>
      ) : (
        <p
          dir={textDirection(row.text)}
          className="leading-relaxed whitespace-pre-wrap select-text! wrap-anywhere"
        >
          {row.text}
        </p>
      )}
    </div>
  );
}
