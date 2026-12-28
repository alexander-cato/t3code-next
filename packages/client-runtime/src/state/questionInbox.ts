import { AuthOrchestrationOperateScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { idleCompactionOf } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";

import { linkCardStillAsks } from "@t3tools/shared/agentAwareness";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { minuteTick } from "../clock.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput.ts";
import {
  hasAmbiguousAccessRequest,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
  userInputDraftKey,
} from "./threadRequests.ts";
import { runAtomCommand } from "./runtime.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import type { createEnvironmentThreadShellAtoms } from "./threadShell.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export function questionKey(
  ref: ScopedThreadRef,
  request: Pick<ThreadPendingUserInput, "requestId">,
) {
  return userInputDraftKey(ref.environmentId, ref.threadId, request.requestId);
}

export function isDirectChoice(request: Pick<ThreadPendingUserInput, "questions">) {
  const [question] = request.questions;
  return (
    request.questions.length === 1 &&
    question !== undefined &&
    !question.multiSelect &&
    question.options.length > 0
  );
}

export interface InboxQuestion {
  readonly key: string;
  readonly source: EnvironmentThreadShell;
  readonly ref: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
}

export interface InboxApproval {
  readonly key: string;
  readonly source: EnvironmentThreadShell;
  readonly ref: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
}

/** Thread keys by what the inbox can answer for them. */
export interface HeldRequests {
  readonly approvals: ReadonlySet<string>;
  readonly questions: ReadonlySet<string>;
  /** Threads that also wait on something only their chat can show, such as a private card. */
  readonly chatOnly: ReadonlySet<string>;
  /** Parents whose subagent's request is in the inbox under the thread that asked it. */
  readonly relayed: ReadonlySet<string>;
}

type RequestShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "hasPendingApprovals" | "hasPendingUserInput"
> &
  Partial<Pick<EnvironmentThreadShell, "pendingDecisionCount" | "pendingSubagentRequest">>;

/** The shell without the requests the inbox holds, leaving what still needs its chat opened. */
export function withoutHeldRequests<Shell extends RequestShell>(
  shell: Shell,
  held: HeldRequests,
): Shell {
  const key = threadKey({ environmentId: shell.environmentId, threadId: shell.id });
  const approvals = shell.hasPendingApprovals && held.approvals.has(key);
  const questions = held.questions.has(key);
  const relayed = shell.pendingSubagentRequest != null && held.relayed.has(key);
  if (!approvals && !questions && !relayed) return shell;
  return {
    ...shell,
    ...(relayed ? { pendingSubagentRequest: null } : {}),
    // The shell surfaces an approval before anything else the thread waits on.
    ...(approvals
      ? {
          hasPendingApprovals: false,
          hasPendingUserInput: shell.hasPendingUserInput || held.chatOnly.has(key),
        }
      : {}),
    ...(questions ? { hasPendingUserInput: false, pendingDecisionCount: 0 } : {}),
  };
}

export function reconcileQuestionQueue(
  previous: { readonly keys: readonly string[]; readonly current: string | null },
  incoming: readonly string[],
) {
  const available = new Set(incoming);
  const remaining = new Set(available);
  const keys = previous.keys.filter((key) => remaining.delete(key));
  keys.push(...remaining);
  const index =
    previous.current === null ? 0 : Math.max(0, previous.keys.indexOf(previous.current));
  const current = previous.keys.slice(index).find((key) => available.has(key)) ?? keys[0] ?? null;
  if (
    current === previous.current &&
    keys.length === previous.keys.length &&
    keys.every((key, i) => previous.keys[i] === key)
  )
    return previous;
  return { keys, current };
}

export type QuestionDrafts = Record<string, Record<string, PendingUserInputDraftAnswer>>;
interface PreparedAnswer {
  readonly model?: { readonly modelSelection?: ModelSelection } | undefined;
  readonly answers: ProviderUserInputAnswers;
  readonly attachments?: UserInputAttachments | undefined;
}

interface QuestionEditing {
  readonly model?: (
    ref: ScopedThreadRef,
    request: ThreadPendingUserInput,
  ) => ModelSelection | undefined;
  readonly reconcileModel?: (ref: ScopedThreadRef, pick: ModelSelection, sequence: number) => void;
  readonly drafts?: Atom.Writable<QuestionDrafts>;
  readonly recoverText?: (ref: ScopedThreadRef, text: string) => void;
  readonly setAside?: (
    ref: ScopedThreadRef,
    request: ThreadPendingUserInput,
    question: ThreadUserInputQuestion,
    text: string | undefined,
  ) => boolean;
  readonly prepare?: (
    ref: ScopedThreadRef,
    request: ThreadPendingUserInput,
    answers: ProviderUserInputAnswers,
  ) => PreparedAnswer | null | Promise<PreparedAnswer | null>;
}

interface AnswerState {
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly status: "ready" | "sending" | "failed";
}

const empty: AnswerState["drafts"] = {};

export function createQuestionInbox(
  registry: AtomRegistry.AtomRegistry,
  shells: Pick<
    ReturnType<typeof createEnvironmentThreadShellAtoms>,
    "quietThreadShellsAtom" | "childThreadInputsAtom"
  >,
  details: Pick<
    ReturnType<typeof createEnvironmentThreadDetailAtoms>,
    "pendingRequestsAtom" | "quietThreadAtom" | "statusAtom"
  >,
  commands: Pick<
    ReturnType<typeof createThreadEnvironmentAtoms>,
    "respondToUserInput" | "dismissUserInput"
  >,
  hasScope: (
    environmentId: ScopedThreadRef["environmentId"],
    scope: AuthEnvironmentScope,
  ) => boolean,
  editing: QuestionEditing = {},
) {
  const draftsAtom = editing.drafts ?? Atom.make<QuestionDrafts>({}).pipe(Atom.keepAlive);
  const states = Atom.make<Record<string, Pick<AnswerState, "status">>>({}).pipe(Atom.keepAlive);
  const answerAtom = Atom.family((key: string) => {
    const draft = Atom.map(draftsAtom, (all) => all[key] ?? empty);
    const status = Atom.map(states, (all) => all[key]?.status ?? "ready");
    return Atom.make((get): AnswerState => ({ drafts: get(draft), status: get(status) }));
  });
  const dispose = onThreadRequestsResolved(
    ({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
      if (!editing.drafts) {
        const drafts = registry.get(draftsAtom);
        for (const id of unansweredRequestIds) {
          const stored = drafts[userInputDraftKey(environmentId, threadId, id)];
          if (!stored) continue;
          for (const { customAnswer } of Object.values(stored)) {
            if (customAnswer?.trim())
              editing.recoverText?.({ environmentId, threadId }, customAnswer);
          }
        }
        registry.set(
          draftsAtom,
          pruneResolvedUserInputDrafts(drafts, environmentId, threadId, pendingRequestIds),
        );
      }
      registry.update(states, (all) =>
        pruneResolvedUserInputDrafts(all, environmentId, threadId, pendingRequestIds),
      );
    },
  );

  // Keep the subscription stable while the clock iterates its live listener set.
  const minute = Atom.make((get) => {
    get.addFinalizer(minuteTick.subscribe(() => get.setSelf(minuteTick.getSnapshot())));
    return minuteTick.getSnapshot();
  });

  // Read owners directly, including delegated children. Parent roll-ups are not extra requests.
  const candidates = Atom.make((get) => {
    const now = `${get(minute)}:00.000Z`;
    return get(shells.quietThreadShellsAtom).filter(
      (source) =>
        source.deletedAt === null &&
        source.archivedAt === null &&
        (source.pendingDecisionCount || source.hasPendingApprovals || source.hasPendingUserInput) &&
        !effectiveSnoozed(source, { now }),
    );
  });
  const queue = Atom.make((get) => {
    const entries: InboxQuestion[] = [];
    let loading = false;
    for (const source of get(candidates)) {
      const ref = { environmentId: source.environmentId, threadId: source.id };
      const pending = get(details.pendingRequestsAtom(ref));
      if (!pending) loading = true;
      for (const request of pending?.userInputs ?? []) {
        if (!request.questions.length || request.responseCapability === "not_resumable") continue;
        entries.push({ key: questionKey(ref, request), source, ref, request });
      }
    }
    return {
      entries: entries.sort(
        (a, b) =>
          a.request.createdAt.localeCompare(b.request.createdAt) || a.key.localeCompare(b.key),
      ),
      loading,
    };
  }).pipe(Atom.setIdleTTL(0));

  const approvals = Atom.make((get) =>
    get(candidates)
      .flatMap((source): InboxApproval[] => {
        const ref = { environmentId: source.environmentId, threadId: source.id };
        return (get(details.pendingRequestsAtom(ref))?.approvals ?? []).map((approval) => ({
          key: questionKey(ref, approval),
          source,
          ref,
          approval,
        }));
      })
      .sort(
        (a, b) =>
          a.approval.createdAt.localeCompare(b.approval.createdAt) || a.key.localeCompare(b.key),
      ),
  );
  const held = Atom.make((get): HeldRequests => {
    const queued = new Set(get(queue).entries.map((entry) => entry.key));
    const result = {
      approvals: new Set<string>(),
      questions: new Set<string>(),
      chatOnly: new Set<string>(),
      relayed: new Set<string>(),
    };
    for (const source of get(candidates)) {
      const ref = { environmentId: source.environmentId, threadId: source.id };
      const pending = get(details.pendingRequestsAtom(ref));
      const inputs = pending?.userInputs ?? [];
      const projection = get(details.quietThreadAtom(ref))?.projection;
      const surfaced = source.source.pendingRuntimeRequest;
      // A private card or a request still loading is only on the shell. One the thread already
      // resolved is the shell catching up, not a request to open.
      const shown = (requests: ReadonlyArray<{ readonly requestId: string }>) =>
        requests.some(({ requestId }) => requestId === surfaced?.id) ||
        projection?.runtimeRequests.some(
          (request) => request.id === surfaced?.id && request.status !== "pending",
        ) === true;
      // The shell surfaces one request, so a newer question hides a private card still waiting.
      const waitingCard = projection?.turnItems.some(
        (item) =>
          item.status === "waiting" &&
          (item.type === "secret_request" ||
            (item.type === "link_request" &&
              !projection.messages.some(
                (message) =>
                  message.role === "user" &&
                  message.createdBy === "user" &&
                  message.scheduledTaskId === undefined &&
                  idleCompactionOf(message) === undefined &&
                  !linkCardStillAsks(item, message.updatedAt),
              ) &&
              !projection.runs.some(
                (run) =>
                  run.status === "completed" &&
                  !linkCardStillAsks(item, run.requestedAt) &&
                  // Compacting an idle thread is no answer; nor can a run without its prompt tell.
                  projection.messages.some(
                    (message) =>
                      message.id === run.userMessageId && idleCompactionOf(message) === undefined,
                  ),
              ))),
      );
      const key = threadKey(ref);
      if (
        waitingCard ||
        inputs.some((request) => !queued.has(questionKey(ref, request))) ||
        // Work only the user can finish reads as a question but has no card to answer.
        backgroundWorkNeedsUserAction(source.pendingBackgroundTasks)
      )
        result.chatOnly.add(key);
      else if (surfaced?.kind === "user_input" ? shown(inputs) : inputs.length > 0)
        result.questions.add(key);
      if (surfaced && surfaced.kind !== "user_input" && shown(pending?.approvals ?? []))
        result.approvals.add(key);
    }
    for (const shell of get(shells.quietThreadShellsAtom)) {
      if (shell.pendingSubagentRequest == null) continue;
      const ref = { environmentId: shell.environmentId, threadId: shell.id };
      const children = get(shells.childThreadInputsAtom(ref)).map((child) =>
        withoutHeldRequests(child, result),
      );
      if (
        children.length > 0 &&
        !children.some((child) => child.hasPendingApprovals || child.hasPendingUserInput)
      )
        result.relayed.add(threadKey(ref));
    }
    return result;
  });
  // The mobile Decisions panel shares the same pending requests as the desktop inbox.
  const decisions = Atom.make((get) => {
    const questions = get(queue);
    const permissions = get(approvals).filter(
      ({ approval }) => approval.accessRequest || approval.responseCapability === "loading",
    );
    return {
      entries: [...permissions, ...questions.entries],
      loading:
        questions.loading ||
        permissions.some(({ approval }) => approval.responseCapability === "loading"),
    };
  });
  const count = Atom.make((get) => get(decisions).entries.length);
  const sources = Atom.make((get) => get(decisions).entries.map((entry) => entry.source));

  // Do not retarget the second tap of a double tap when the next card moves under it.
  let lastTap: { key: string; at: number } | undefined;
  function takeTap(key: string) {
    const at = performance.now();
    if (lastTap && lastTap.key !== key && at - lastTap.at < 350) return false;
    lastTap = { key, at };
    return true;
  }
  // An environment can still be connected while only the asking thread is resynchronizing.
  function beginAccessDecision(
    ref: ScopedThreadRef,
    approval: ThreadPendingApproval,
    decision: ProviderApprovalDecision,
    tap = true,
  ) {
    if (
      (decision !== "accept" && decision !== "decline") ||
      !approval.accessRequest ||
      registry.get(details.statusAtom(ref)) !== "live" ||
      !hasScope(ref.environmentId, AuthOrchestrationOperateScope)
    )
      return false;
    const pending = registry
      .get(details.pendingRequestsAtom(ref))
      ?.approvals.find(
        (item) => item.requestId === approval.requestId && item.createdAt === approval.createdAt,
      );
    if (
      pending?.responseCapability !== "live" ||
      !pending.accessRequest ||
      (pending.accessRequest !== approval.accessRequest &&
        JSON.stringify(pending.accessRequest) !== JSON.stringify(approval.accessRequest)) ||
      (decision === "accept" && hasAmbiguousAccessRequest(pending.accessRequest)) ||
      (decision === "accept" &&
        !pending.accessRequest.scopes.every((scope) =>
          hasScope(ref.environmentId, scope as AuthEnvironmentScope),
        ))
    )
      return false;
    return !tap || takeTap(questionKey(ref, approval));
  }
  function actions(
    ref: ScopedThreadRef,
    request: ThreadPendingUserInput,
    state: AnswerState = registry.get(answerAtom(questionKey(ref, request))),
    drafts: AnswerState["drafts"] = seedUserInputDraftAnswers(request.questions, state.drafts),
  ) {
    const key = questionKey(ref, request);
    const answers = buildPendingUserInputAnswers(request.questions, drafts);
    const direct = isDirectChoice(request);
    const current = (expected = state) =>
      (registry.get(draftsAtom)[key] ?? empty) === expected.drafts &&
      (registry.get(states)[key]?.status ?? "ready") === expected.status &&
      expected.status !== "sending" &&
      live();
    const live = () =>
      registry.get(details.statusAtom(ref)) === "live" &&
      hasScope(ref.environmentId, AuthOrchestrationOperateScope) &&
      registry
        .get(details.pendingRequestsAtom(ref))
        ?.userInputs.some(
          (pending) =>
            pending.requestId === request.requestId &&
            pending.createdAt === request.createdAt &&
            pending.responseCapability !== "not_resumable" &&
            (pending === request || JSON.stringify(pending) === JSON.stringify(request)),
        );
    const status = (next: AnswerState["status"]) => {
      const token = { status: next };
      registry.update(states, (all) => ({ ...all, [key]: token }));
      return token;
    };
    const edit = (question: ThreadUserInputQuestion, draft: PendingUserInputDraftAnswer) => {
      registry.update(draftsAtom, (all) => ({
        ...all,
        [key]: { ...all[key], [question.id]: draft },
      }));
      status("ready");
    };
    const select = (question: ThreadUserInputQuestion, selected: PendingUserInputDraftAnswer) => {
      const text = state.drafts[question.id]?.customAnswer;
      if (editing.setAside?.(ref, request, question, text) === false) {
        status("failed");
        return false;
      }
      if (text?.trim()) editing.recoverText?.(ref, text);
      edit(question, selected);
      return true;
    };
    const submit = async (
      answer: ProviderUserInputAnswers | null | undefined,
      tap: boolean,
      prepared?: PreparedAnswer,
      choice?: { question: ThreadUserInputQuestion; selected: PendingUserInputDraftAnswer },
    ) => {
      if (!current() || answer === null || (answer === undefined && !request.dismissible)) return;
      if (tap && !takeTap(key)) return;
      if (
        choice &&
        (editing.setAside || editing.recoverText) &&
        !select(choice.question, choice.selected)
      )
        return;
      const modelSelection =
        answer !== undefined && request.responseCapability === "message"
          ? prepared?.model
            ? prepared.model.modelSelection
            : editing.model?.(ref, request)
          : undefined;
      const sending = status("sending");
      const fail = () => {
        if (registry.get(states)[key] === sending) status("failed");
      };
      if (answer !== undefined && !prepared && !choice && editing.prepare) {
        try {
          const ready = await editing.prepare(ref, request, answer);
          if (
            !ready ||
            request.questions.some(
              ({ id }) =>
                (drafts[id]?.attachmentCount ?? 0) !== (ready.attachments?.[id]?.length ?? 0),
            ) ||
            !live() ||
            registry.get(states)[key] !== sending ||
            (registry.get(draftsAtom)[key] ?? empty) !== state.drafts
          )
            return fail();
          prepared = ready;
        } catch {
          return fail();
        }
      }
      const attachments = prepared?.attachments;
      const input = { threadId: ref.threadId, requestId: request.requestId };
      const environmentId = ref.environmentId;
      const result =
        answer === undefined
          ? await runAtomCommand(registry, commands.dismissUserInput, { environmentId, input })
          : await runAtomCommand(registry, commands.respondToUserInput, {
              environmentId,
              input: {
                ...input,
                answers: prepared?.answers ?? answer,
                ...(modelSelection ? { modelSelection } : {}),
                ...(attachments ? { attachmentsByQuestionId: attachments } : {}),
              },
            });
      if (result._tag === "Failure") fail();
      else if (modelSelection) editing.reconcileModel?.(ref, modelSelection, result.value.sequence);
      return result;
    };
    return {
      drafts,
      answers,
      direct,
      canSendCustom:
        answers !== null &&
        request.questions.some(
          ({ id }) => drafts[id]?.customAnswer?.trim() || (drafts[id]?.attachmentCount ?? 0) > 0,
        ),
      choose(question: ThreadUserInputQuestion, value: string, tap = true) {
        if (
          !request.questions.includes(question) ||
          !question.options.some((option) => (option.value ?? option.label) === value)
        )
          return;
        const selected = togglePendingUserInputOptionSelection(
          question,
          drafts[question.id],
          value,
        );
        if (direct) {
          if (!selected.selectedOptionValues?.includes(value)) return;
          return submit(
            buildPendingUserInputAnswers(request.questions, { [question.id]: selected }),
            tap,
            undefined,
            { question, selected },
          );
        }
        if (!current()) return;
        select(question, selected);
      },
      edit(question: ThreadUserInputQuestion, text: string) {
        const latest = registry.get(answerAtom(key));
        if (
          !current(latest) ||
          !request.questions.includes(question) ||
          question.allowCustomAnswer === false
        )
          return;
        const draft = setPendingUserInputCustomAnswer(question, latest.drafts[question.id], text);
        edit(question, draft);
      },
      send: (tap = true) => submit(answers, tap),
      sendPrepared: (
        prepared: ProviderUserInputAnswers,
        attachments?: UserInputAttachments,
        model?: PreparedAnswer["model"],
      ) => submit(prepared, false, { answers: prepared, attachments, model }),
      dismiss: (tap = true) => submit(undefined, tap),
    };
  }
  return {
    sources,
    count,
    queue,
    decisions,
    approvals,
    held,
    answerAtom,
    actions,
    beginAccessDecision,
    dispose,
    draftsAtom,
  };
}
