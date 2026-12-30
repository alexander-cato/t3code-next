import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  APPROVAL_DETAILS_LOADING,
  fullAccessOverrideExplanation,
  providerApprovalRows,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, type ReactNode } from "react";
import { useEnvironmentScope } from "../../state/session";
import {
  childThreadApprovalsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AccessRequestDetails } from "./AccessRequestDetails";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { ProviderApprovalDetails } from "./ProviderApprovalDetails";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

/** `heading` names the chat asking; leave it out where its title already shows above. */
export function ApprovalCard({
  entry,
  heading = true,
  inboxHeader,
  onOpenThread,
  live = true,
  onResponding,
}: {
  entry: ChildThreadApproval;
  heading?: boolean;
  inboxHeader?: ReactNode;
  onOpenThread?: OpenThread;
  live?: boolean;
  /** Runs before the buttons disable, which would drop their focus, and when they return. */
  onResponding?: () => void;
}) {
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const canRespond = canOperate && live;
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  const access = approval.accessRequest;
  const providerDetails =
    approval.pushHooks || access ? undefined : providerApprovalRows(approval, messages);
  const submit = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (!canRespond || responding) return;
    onResponding?.();
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: { threadId: entry.thread.threadId, requestId, decision },
    });
    // An accepted answer keeps this card disabled until the request leaves.
    // Other views keep their own state; the server stores only the first answer.
    if (result._tag === "Success") return result;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      );
    }
    setResponding(false);
    onResponding?.();
    return result;
  };
  const childLink =
    onOpenThread === undefined ? (
      entry.title
    ) : (
      <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
        {entry.title}
      </InlineButton>
    );
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className={
        inboxHeader
          ? "flex min-h-0 flex-col"
          : heading
            ? "rounded-lg border border-border bg-background p-3 text-xs"
            : "text-sm"
      }
    >
      {heading ? (
        <p className="mb-2 font-medium">
          <T>
            Approval needed from <Var>{childLink}</Var>
          </T>
        </p>
      ) : null}
      {approval.responseCapability === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {messages(APPROVAL_DETAILS_LOADING)}
        </p>
      ) : access ? (
        <AccessRequestDetails
          key={approval.requestId}
          threadRef={entry.thread}
          canOperate={canOperate}
          approval={approval}
          placement={inboxHeader ? "inbox" : heading ? "child" : "work"}
          inboxHeader={inboxHeader}
          disabled={!live || responding}
          onRespond={(decision) => submit(approval.requestId, decision)}
          error={error}
        />
      ) : (
        <>
          {approval.pushHooks ? (
            <>
              <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
              <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
            </>
          ) : providerDetails ? (
            <ProviderApprovalDetails {...providerDetails} />
          ) : (
            <ApprovalText text={approval.detail || approval.requestKind} />
          )}
          {approval.appName ? (
            <p className="mt-2 text-muted-foreground">{approval.appName}</p>
          ) : null}
          {approval.responseCapability !== "live" ? (
            <p className="mt-2 text-warning">
              <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
            </p>
          ) : null}
          {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
          {approval.fullAccessOverride ? (
            <p className="mt-2 text-muted-foreground">
              {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <ComposerPendingApprovalActions
              environmentId={entry.thread.environmentId}
              requestId={approval.requestId}
              isResponding={responding}
              canRespond={approval.responseCapability === "live"}
              disabled={!canRespond}
              options={approval.options}
              onRespondToApproval={submit}
            />
          </div>
          {error !== null ? (
            <p role="alert" className="mt-2 text-destructive">
              {error}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export function InboxAccessRequest({
  entry,
  heading = false,
}: {
  entry: ChildThreadApproval;
  heading?: boolean;
}) {
  const live = useAtomValue(environmentThreadDetails.statusAtom(entry.thread)) === "live";
  return <ApprovalCard entry={entry} heading={heading} live={live} />;
}

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: OpenThread;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ApprovalCard
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}
