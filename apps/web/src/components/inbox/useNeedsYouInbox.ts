import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { delegatedWorkerAttentionByParent } from "@t3tools/client-runtime/state/delegated-worker-attention";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type InboxApproval,
  type InboxQuestion,
  withoutHeldRequests,
} from "@t3tools/client-runtime/state/question-inbox";

import { type NeedsYouEntry, rankNeedsYou } from "../../needsYou";
import {
  useDelegatedUnderParent,
  useHiddenThreadKeys,
  useQuietThreadShells,
} from "../../state/entities";
import { questionInbox } from "../../state/questionInbox";
import { useSnoozeWakeClock } from "../Sidebar.logic";

export type NeedsYouItem =
  | ({ readonly kind: "approval" } & InboxApproval)
  | ({ readonly kind: "question" } & InboxQuestion)
  /** Waits on something only its chat can show. */
  | { readonly kind: "chat"; readonly key: string; readonly entry: NeedsYouEntry };

/**
 * Everything waiting on the user, each once: approvals, then questions, then chats to open. Keeps
 * the asking threads' details loaded, so use it only for visible UI.
 */
export function useNeedsYouInbox(): {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly loading: boolean;
} {
  const approvals = useAtomValue(questionInbox.approvals);
  const { entries, loading } = useAtomValue(questionInbox.queue);
  const held = useAtomValue(questionInbox.held);
  const shells = useQuietThreadShells();
  const hidden = useHiddenThreadKeys();
  const delegatedUnderParent = useDelegatedUnderParent();
  const clockMs = useSnoozeWakeClock(shells);
  const chats = rankNeedsYou(
    shells
      .filter((shell) => !hidden.has(threadKey(scopeThreadRef(shell.environmentId, shell.id))))
      .map((shell) => withoutHeldRequests(shell, held)),
    {
      now: new Date(clockMs).toISOString(),
      delegatedUnderParent,
      workerAttention: delegatedWorkerAttentionByParent(shells),
    },
  );
  return {
    items: [
      ...approvals.map((item) => ({ kind: "approval" as const, ...item })),
      ...entries.map((item) => ({ kind: "question" as const, ...item })),
      ...chats.map((entry) => ({ kind: "chat" as const, key: `chat:${entry.key}`, entry })),
    ],
    loading,
  };
}
