import {
  delegatedWorkerAttentionDescription,
  delegatedWorkerAttentionTitle,
  type DelegatedWorkerAttention,
} from "@t3tools/client-runtime/state/delegated-worker-attention";
import { mSource, msg, plural, part } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { Fragment } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { InlineButton } from "../ui/button";
import type { ThreadNowItem } from "./ThreadNow";

/**
 * Delegated workers the server's health check gave up on, at the end of their parent's timeline:
 * the cause, a way to open each worker, and Stop for the run the check flagged. Restart stays
 * out until the server offers a restart that names that run.
 */
export function workerAttentionNowItem(
  input: {
    readonly workers: ReadonlyArray<DelegatedWorkerAttention>;
    /** The open thread is the worker itself: no link to it, and a message is its other way out. */
    readonly self?: boolean;
    readonly canStop: boolean;
    readonly stoppingRunId: string | null;
    readonly onOpen: (attention: DelegatedWorkerAttention) => void;
    readonly onStop: (attention: DelegatedWorkerAttention) => void;
  },
  resolve: MessageResolver = mSource,
): (ThreadNowItem & { readonly waitingLabel: string }) | null {
  const first = input.workers[0];
  if (!first) return null;
  const stopping = input.stoppingRunId === first.runId;
  return {
    id: `worker-attention:${first.runId}`,
    icon: <TriangleAlertIcon className="text-warning-foreground" />,
    title:
      input.workers.length === 1
        ? delegatedWorkerAttentionTitle(first.reason, resolve)
        : resolve(
            msg`${plural({ count: input.workers.length }, { other: part`${{ count: input.workers.length }} workers need you` })}`,
          ),
    waitingLabel: resolve(msg("Worker needs you")),
    description: input.self ? (
      <>
        {delegatedWorkerAttentionDescription(first.reason, resolve)}{" "}
        {resolve(msg("Send it a message to get it going, or stop this run."))}
      </>
    ) : (
      <>
        {delegatedWorkerAttentionDescription(first.reason, resolve)}{" "}
        {input.workers.map((worker, index) => (
          <Fragment key={worker.runId}>
            {index > 0 ? " " : null}
            <span className="whitespace-nowrap">
              <InlineButton tone="muted" onClick={() => input.onOpen(worker)}>
                {worker.workerTitle}
              </InlineButton>
              {index < input.workers.length - 1 ? "," : null}
            </span>
          </Fragment>
        ))}
      </>
    ),
    actions: (
      <>
        {input.self ? null : (
          <InlineButton onClick={() => input.onOpen(first)}>
            {resolve(msg("Open worker"))}
          </InlineButton>
        )}
        {input.canStop ? (
          <>
            {input.self ? null : <span aria-hidden>·</span>}
            <InlineButton disabled={stopping} onClick={() => input.onStop(first)}>
              {stopping
                ? resolve(msg("Stopping…"))
                : resolve(msg({ context: "stop a stuck delegated worker's run" })`Stop worker`)}
            </InlineButton>
          </>
        ) : null}
      </>
    ),
  };
}
