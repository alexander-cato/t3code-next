import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { delegatedWorkerAttentionByParent } from "@t3tools/client-runtime/state/delegated-worker-attention";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type HeldRequests,
  type InboxApproval,
  type InboxQuestion,
  withoutHeldRequests,
} from "@t3tools/client-runtime/state/question-inbox";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { type NeedsYouEntry, rankNeedsYou } from "../../needsYou";
import {
  useDelegatedUnderParent,
  useHiddenThreadKeys,
  useQuietThreadShells,
} from "../../state/entities";
import { questionInbox } from "../../state/questionInbox";
import { providersByEnvironmentIgnoringCheckedAtAtom } from "../../state/server";
import { useSnoozeWakeClock } from "../Sidebar.logic";
import { useSidebarVisibility } from "../ui/sidebar";

export type NeedsYouItem =
  | ({ readonly kind: "approval" } & InboxApproval)
  | ({ readonly kind: "question" } & InboxQuestion)
  /** Waits on something only its chat can show. */
  | { readonly kind: "chat"; readonly key: string; readonly entry: NeedsYouEntry };

interface InboxRequests {
  readonly approvals: ReadonlyArray<InboxApproval>;
  readonly queue: { readonly entries: ReadonlyArray<InboxQuestion>; readonly loading: boolean };
  readonly held: HeldRequests;
}

const noProvidersAtom = Atom.make(() => undefined);
const liveRequestsAtom = Atom.make((get): InboxRequests => ({
  approvals: get(questionInbox.approvals),
  queue: get(questionInbox.queue),
  held: get(questionInbox.held),
}));
const noRequestsAtom = Atom.make((): InboxRequests => ({
  approvals: [],
  queue: { entries: [], loading: false },
  held: {
    approvals: new Set(),
    questions: new Set(),
    chatOnly: new Set(),
    relayed: new Set(),
  },
}));

/**
 * Everything waiting on the user, each once: approvals, then questions, then chats to open. Keeps
 * the asking threads' details loaded, so use it only for visible UI, or pass `enabled`.
 */
export function useNeedsYouInbox(enabled = true): {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly loading: boolean;
} {
  const { approvals, queue, held } = useAtomValue(enabled ? liveRequestsAtom : noRequestsAtom);
  const shells = useQuietThreadShells();
  const providersByEnvironment = useAtomValue(
    enabled && shells.some((shell) => shell.runtime?.signInRequiredInstanceId != null)
      ? providersByEnvironmentIgnoringCheckedAtAtom
      : noProvidersAtom,
  );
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
      ...(providersByEnvironment && { providersByEnvironment }),
      workerAttention: delegatedWorkerAttentionByParent(shells),
    },
  );
  return {
    items: [
      ...approvals.map((item) => ({ kind: "approval" as const, ...item })),
      ...queue.entries.map((item) => ({ kind: "question" as const, ...item })),
      ...chats.map((entry) => ({ kind: "chat" as const, key: `chat:${entry.key}`, entry })),
    ],
    loading: queue.loading,
  };
}

/** The inbox's size. Holds the last one while the sidebar is closed, so nothing loads for it. */
export function useSidebarNeedsYouCount(): number {
  const visible = useSidebarVisibility();
  const live = useNeedsYouInbox(visible).items.length;
  const [shown, setShown] = useState(live);
  if (visible && shown !== live) setShown(live);
  return visible ? live : shown;
}
