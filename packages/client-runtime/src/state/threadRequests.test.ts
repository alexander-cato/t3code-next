import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { minuteTick } from "../clock.ts";
import {
  createQuestionInbox,
  reconcileQuestionQueue,
  withoutHeldRequests,
} from "./questionInbox.ts";

import { type EnvironmentThreadShell, presentThreadShell } from "./models.ts";
import { threadKey } from "./entities.ts";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { togglePendingUserInputOptionSelection } from "./pendingUserInput.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  getProjectionArrayReplacementIndex,
} from "./orchestrationV2Projection.ts";
import { v2Now, v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  accessRequestView,
  createQuestionHistoryProjector,
  createChildThreadApprovalsAtom,
  type PendingThreadRequests,
  derivePendingThreadRequests,
  approvalTextParts,
  declinePendingApprovals,
  deriveTranscriptHolds,
  deriveTranscriptWait,
  sendApprovalFeedback,
  makeThreadRequestsResolvedAnnouncer,
  onThreadRequestsResolved,
  appendUnsentAnswers,
  displacedCustomAnswer,
  pruneResolvedUserInputDrafts,
  seedUserInputDraftAnswers,
  unsentCustomAnswers,
  userInputDraftKey,
  type ApprovalResponder,
  type ThreadRequestsResolved,
  type ThreadPendingApproval,
} from "./threadRequests.ts";

const requestId = RuntimeRequestId.make("async-question");
const nodeId = NodeId.make("async-question-node");

describe("declining approvals before sending", () => {
  const approval: ThreadPendingApproval = {
    requestId,
    requestKind: "command",
    createdAt: "2026-10-19T00:00:00Z",
    responseCapability: "live",
  };
  const second: ThreadPendingApproval = {
    ...approval,
    requestId: RuntimeRequestId.make("second-approval"),
  };

  it("declines every pending approval before the send continues", async () => {
    let resolve!: (value: Awaited<ReturnType<ApprovalResponder>>) => void;
    const firstResponse = new Promise<Awaited<ReturnType<ApprovalResponder>>>((done) => {
      resolve = done;
    });
    const respond = vi.fn<ApprovalResponder>(async (id) =>
      id === requestId ? firstResponse : AsyncResult.success(undefined),
    );
    const send = vi.fn();
    const submission = (async () => {
      if (await declinePendingApprovals([approval, second], respond)) send();
    })();
    expect(respond).toHaveBeenCalledWith(requestId, "decline");
    expect(send).not.toHaveBeenCalled();
    resolve(AsyncResult.success(undefined));
    await submission;
    expect(respond).toHaveBeenCalledWith(second.requestId, "decline");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([AsyncResult.failure(Cause.fail("decline failed"))])(
    "does not send when a decline is unsuccessful: %s",
    async (response) => {
      const send = vi.fn();
      if (await declinePendingApprovals([approval], async () => response)) send();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("skips approvals the provider can no longer answer", async () => {
    const respond = vi.fn(async () => AsyncResult.success(undefined));
    expect(
      await declinePendingApprovals(
        [{ ...approval, responseCapability: "not_resumable" }],
        respond,
      ),
    ).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  it("sends feedback only to the displayed request, leaving other approvals pending", async () => {
    const respond = vi.fn<ApprovalResponder>(async () => AsyncResult.success(undefined));
    const pending = derivePendingThreadRequests({
      runtimeRequests: [
        {
          ...projection.runtimeRequests[0]!,
          kind: "command",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("claude-session"),
            supportsFeedback: true,
          },
        },
        { ...projection.runtimeRequests[0]!, id: second.requestId, kind: "command" },
      ],
      turnItems: [],
    });
    expect(await sendApprovalFeedback(pending.approvals[0]!, "  Safer please.  ", respond)).toBe(
      true,
    );
    expect(respond.mock.calls).toEqual([[approval.requestId, "decline", "Safer please."]]);
  });
});

describe("pruning resolved user input drafts", () => {
  const answered = userInputDraftKey("env", "thread", "answered");
  const pending = userInputDraftKey("env", "thread", "pending");
  const otherThread = userInputDraftKey("env", "thread-2", "answered");
  const otherEnvironment = userInputDraftKey("env-2", "thread", "answered");
  const drafts = {
    [answered]: 1,
    [pending]: 2,
    [otherThread]: 3,
    [otherEnvironment]: 4,
  };

  it("drops only the thread's requests that are no longer pending", () => {
    expect(pruneResolvedUserInputDrafts(drafts, "env", "thread", ["pending"])).toEqual({
      [pending]: 2,
      [otherThread]: 3,
      [otherEnvironment]: 4,
    });
  });
});

describe("returning unsent answers", () => {
  it("takes only the typed answers of the unanswered requests on that thread", () => {
    const drafts = {
      [userInputDraftKey("env", "thread", "stopped")]: {
        color: { customAnswer: "  Deep teal " },
        size: { selectedOptionValues: ["Large"] },
      },
      [userInputDraftKey("env", "thread", "answered")]: { color: { customAnswer: "Red" } },
      [userInputDraftKey("env", "thread-2", "stopped")]: { color: { customAnswer: "Blue" } },
    };
    expect(unsentCustomAnswers(drafts, "env", "thread", ["stopped"])).toEqual(["Deep teal"]);
  });

  it("puts them after the composer's own text", () => {
    expect(appendUnsentAnswers("", ["Deep teal"])).toBe("Deep teal");
    expect(appendUnsentAnswers("my draft\n", ["Deep teal", "Large"])).toBe(
      "my draft\n\nDeep teal\n\nLarge",
    );
  });
});

describe("displacedCustomAnswer", () => {
  const question = { id: "color", options: [{ label: "Red" }, { label: "Green" }] };

  it("hands back typed text an option replaced", () => {
    const draft = { customAnswer: "Neither. Use a deep teal gradient. " };
    const next = togglePendingUserInputOptionSelection(question, draft, "Green");
    expect(displacedCustomAnswer(draft, next)).toBe("Neither. Use a deep teal gradient.");
  });

  it("hands back nothing when the option was not taken or nothing was typed", () => {
    const draft = { customAnswer: "teal" };
    expect(
      displacedCustomAnswer(draft, togglePendingUserInputOptionSelection(question, draft, "Blue")),
    ).toBe("");
    const blank = { customAnswer: "  " };
    expect(
      displacedCustomAnswer(blank, togglePendingUserInputOptionSelection(question, blank, "Red")),
    ).toBe("");
  });
});

describe("announcing resolved thread requests", () => {
  const environmentId = EnvironmentId.make("env");
  const threadId = v2Projection.thread.id;
  const first = RuntimeRequestId.make("first");
  const second = RuntimeRequestId.make("second");

  function record() {
    const events: ThreadRequestsResolved[] = [];
    const unsubscribe = onThreadRequestsResolved((event) => events.push(event));
    return { events, [Symbol.dispose]: unsubscribe };
  }

  it("announces the first projection, then only when a request leaves pending", () => {
    using recorder = record();
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);

    const pending = (id: RuntimeRequestId) => ({ id, status: "pending" as const });
    announce([pending(first)]);
    announce([pending(first), pending(second)]);
    announce([pending(first), pending(second)]);
    announce([{ id: first, status: "cancelled" }, pending(second)]);
    announce([
      { id: first, status: "cancelled" },
      { id: second, status: "resolved", answers: { color: "Red" } },
    ]);

    expect(recorder.events).toEqual([
      { environmentId, threadId, pendingRequestIds: [first], unansweredRequestIds: [] },
      { environmentId, threadId, pendingRequestIds: [second], unansweredRequestIds: [first] },
      { environmentId, threadId, pendingRequestIds: [], unansweredRequestIds: [first] },
    ]);
  });

  it("counts a question that settles without answers as unanswered", () => {
    using recorder = record();
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
    const answered = { id: second, status: "resolved" as const, answers: { color: "Red" } };

    announce([
      { id: first, status: "pending" },
      { id: second, status: "pending" },
    ]);
    announce([{ id: first, status: "resolved" }, answered]);

    expect(recorder.events.at(-1)).toEqual({
      environmentId,
      threadId,
      pendingRequestIds: [],
      unansweredRequestIds: [first],
    });
  });
});

describe("initial user input drafts", () => {
  const questions = [
    { id: "editor", initialAnswer: "  Proposed commit\n\n" },
    { id: "empty", initialAnswer: "" },
    { id: "ordinary" },
    { id: "choices", initialAnswer: "Ignore this", allowCustomAnswer: false },
  ];

  it("seeds editable answers and preserves edits and selections on later snapshots", () => {
    const seeded = seedUserInputDraftAnswers(questions, {});
    expect(seeded).toEqual({
      editor: { customAnswer: "  Proposed commit\n\n" },
      empty: { customAnswer: "" },
    });
    const edits = {
      ...seeded,
      editor: { customAnswer: "" },
      empty: { selectedOptionValues: ["empty"], customAnswer: "" },
    };
    expect(seedUserInputDraftAnswers(questions, edits)).toEqual(edits);
    expect(
      seedUserInputDraftAnswers(questions, { editor: { customAnswer: "Edited commit" } }).editor,
    ).toEqual({ customAnswer: "Edited commit" });
    expect(seedUserInputDraftAnswers(questions, {}).editor).toEqual({
      customAnswer: "  Proposed commit\n\n",
    });
  });
});
const projection: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  runtimeRequests: [
    {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: v2Now,
      resolvedAt: null,
    },
  ],
  turnItems: [
    {
      id: TurnItemId.make("async-question-item"),
      threadId: v2Projection.thread.id,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      type: "user_input_request",
      requestId,
      responseMode: "message",
      questions: [
        {
          id: "next",
          header: "Next",
          question: "What should happen next?",
          required: true,
          allowCustomAnswer: false,
          options: [{ label: "Continue", value: "  continue  ", description: "Resume work" }],
        },
      ],
    },
  ],
};

describe("pending v2 questions", () => {
  it("sends only to the displayed owner once and never answers a replacement", async () => {
    const registry = AtomRegistry.make();
    using clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-06-21T00:00");
    using ticks = vi.spyOn(minuteTick, "subscribe").mockImplementation(() => () => {});
    const owners = [EnvironmentId.make("local"), EnvironmentId.make("remote")].map((id) => ({
      ...presentThreadShell(id, {
        ...v2ThreadShell,
        pendingRuntimeRequest:
          id === "local"
            ? {
                kind: "user_input",
                id: RuntimeRequestId.make("private"),
                createdAt: v2Now,
                userOnly: true,
              }
            : null,
      }),
      hasPendingApprovals: id === "remote",
      snoozedAt: "2026-06-20T23:59:00.000Z",
      snoozedUntil: "2026-06-21T00:01:00.000Z",
    }));
    const pending = derivePendingThreadRequests(projection);
    const remote = Atom.make(pending);
    const local = Atom.make(pending);
    const send = vi.fn(() => Effect.succeed({ sequence: 1 }));
    const dismiss = vi.fn(() => Effect.succeed({ sequence: 2 }));
    const pick = { instanceId: ProviderInstanceId.make("provider-a"), model: "chosen" };
    let selection: typeof pick | undefined;
    const inbox = createQuestionInbox(
      registry,
      {
        quietThreadShellsAtom: Atom.make(owners),
        childThreadInputsAtom: () => Atom.make<EnvironmentThreadShell[]>([]),
      },
      {
        pendingRequestsAtom: (ref) =>
          ref.environmentId === owners[0]!.environmentId ? local : remote,
        quietThreadAtom: () => Atom.make(null),
        statusAtom: () => Atom.make("live" as const),
      },
      {
        respondToUserInput: { label: "answer", run: send },
        dismissUserInput: { label: "dismiss", run: dismiss },
      },
      () => true,
      {
        model: () => selection,
        prepare: (_, __, answers) => ({ answers }),
      },
    );
    const unmount = registry.mount(inbox.count);
    expect(registry.get(inbox.count)).toBe(1);
    clock.mockReturnValue("2026-06-21T00:01");
    ticks.mock.calls[0]![0]();
    expect(registry.get(inbox.count)).toBe(2);
    // Re-subscribing inside a tick would add the listener back into the live iteration.
    expect(ticks).toHaveBeenCalledTimes(1);
    registry.set(local, { approvals: [], userInputs: [] });
    expect(registry.get(inbox.count)).toBe(1);
    expect(registry.get(inbox.sources)).toEqual([owners[1]]);
    registry.set(local, pending);
    const rows = registry.get(inbox.queue).entries;
    expect(rows).toHaveLength(2);
    const row = rows.find((item) => item.source === owners[1])!;
    const action = inbox.actions(row.ref, row.request, registry.get(inbox.answerAtom(row.key)));
    const choose = () => action.choose(row.request.questions[0]!, "  continue  ", false);
    registry.set(remote, { approvals: [], userInputs: [{ ...row.request, questions: [] }] });
    await choose();
    expect(send).not.toHaveBeenCalled();
    registry.set(remote, pending);
    await Promise.all([choose(), choose()]);
    expect(send).toHaveBeenCalledExactlyOnceWith(registry, {
      environmentId: owners[1]!.environmentId,
      input: { threadId: owners[1]!.id, requestId, answers: { next: "  continue  " } },
    });
    expect(dismiss).not.toHaveBeenCalled();
    registry.set(remote, { approvals: [], userInputs: [] });
    expect(registry.get(inbox.queue).entries.map((item) => item.source)).toEqual([owners[0]]);
    const sibling = registry.get(inbox.queue).entries[0]!;
    const reply = inbox.actions(sibling.ref, sibling.request, undefined, {
      next: { selectedOptionValues: ["  continue  "] },
    });
    selection = pick;
    const submitted = reply.send(false);
    selection = undefined;
    await submitted;
    expect(send).toHaveBeenLastCalledWith(registry, {
      environmentId: owners[0]!.environmentId,
      input: {
        threadId: owners[0]!.id,
        requestId,
        answers: { next: "  continue  " },
        modelSelection: pick,
      },
    });
    unmount();
    inbox.dispose();
    registry.dispose();
  });

  it("leaves a chat to open only while it waits on something the inbox cannot answer", () => {
    const registry = AtomRegistry.make();
    const environmentId = EnvironmentId.make("local");
    const answerable = derivePendingThreadRequests(projection);
    const unanswerable = {
      ...answerable,
      userInputs: [
        ...answerable.userInputs,
        {
          ...answerable.userInputs[0]!,
          requestId: RuntimeRequestId.make("stale"),
          responseCapability: "not_resumable" as const,
        },
      ],
    };
    const approvalId = RuntimeRequestId.make("approval");
    const approvable = {
      ...answerable,
      approvals: [
        {
          requestId: approvalId,
          requestKind: "command" as const,
          createdAt: "2026-06-19T00:00:00.000Z",
          responseCapability: "live" as const,
        },
      ],
    };
    const asks = { kind: "user_input" as const, id: requestId, createdAt: v2Now };
    const withCard = (
      card:
        | { type: "link_request"; linkStatus: "pending" | "linked" }
        | { type: "secret_request"; label: string; secretStatus: "pending" },
      status: "waiting" | "completed" = "waiting",
    ): OrchestrationV2ThreadProjection => ({
      ...projection,
      turnItems: [
        {
          id: TurnItemId.make("card"),
          threadId: projection.thread.id,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status,
          title: null,
          startedAt: v2Now,
          completedAt: null,
          updatedAt: v2Now,
          reason: "Needed for the deploy",
          ...card,
        },
        ...projection.turnItems,
      ],
    });
    const later = DateTime.add(v2Now, { minutes: 1 });
    const link = { type: "link_request", linkStatus: "pending" } as const;
    const secret = { type: "secret_request", label: "Token", secretStatus: "pending" } as const;
    const prompt: OrchestrationV2ThreadProjection["messages"][number] = {
      id: MessageId.make("later"),
      threadId: projection.thread.id,
      runId: null,
      nodeId: null,
      createdBy: "user",
      creationSource: "web",
      role: "user",
      text: "Do this instead",
      attachments: [],
      streaming: false,
      createdAt: later,
      updatedAt: later,
    };
    const run: OrchestrationV2ThreadProjection["runs"][number] = {
      id: RunId.make("later"),
      threadId: projection.thread.id,
      ordinal: 1,
      providerInstanceId: projection.thread.providerInstanceId,
      modelSelection: projection.thread.modelSelection,
      providerThreadId: null,
      userMessageId: prompt.id,
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: later,
      startedAt: later,
      completedAt: later,
      checkpointId: null,
      contextHandoffId: null,
    };
    const cards: Record<string, OrchestrationV2ThreadProjection> = {
      "question-over-link": withCard(link),
      "question-over-secret": withCard(secret),
      "link-over-question": withCard(link),
      "approval-over-secret": withCard(secret),
      "link-resolved": withCard({ ...link, linkStatus: "linked" }, "completed"),
      "link-passed-by-message": { ...withCard(link), messages: [prompt] },
      "link-passed-by-run": {
        ...withCard(link),
        messages: [{ ...prompt, createdBy: "agent" }],
        runs: [run],
      },
      "link-over-idle-compaction": {
        ...withCard(link),
        messages: [
          {
            ...prompt,
            createdBy: "agent",
            creationSource: "server",
            text: "/compact",
            idleCompaction: "beforeCacheExpires",
          },
        ],
        runs: [run],
      },
    };
    const shell = (
      id: string,
      fields: Partial<typeof v2ThreadShell>,
      relayed: "approval" | "user_input" | null = null,
    ) =>
      presentThreadShell(
        environmentId,
        {
          ...v2ThreadShell,
          id: ThreadId.make(id),
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
          ...fields,
        },
        relayed,
      );
    const shells = [
      shell("question", { pendingRuntimeRequest: asks }),
      shell("approval-and-decision", {
        pendingRuntimeRequest: { ...asks, kind: "command" },
        pendingDecisionCount: 1,
      }),
      shell("just-answered", { pendingRuntimeRequest: asks }),
      shell("loading", { pendingRuntimeRequest: asks }),
      shell("private", {
        pendingRuntimeRequest: { ...asks, id: RuntimeRequestId.make("card"), userOnly: true },
      }),
      shell("question-over-link", { pendingRuntimeRequest: asks }),
      shell("question-over-secret", { pendingRuntimeRequest: asks }),
      shell("link-over-question", {
        pendingRuntimeRequest: { ...asks, id: RuntimeRequestId.make("card"), userOnly: true },
      }),
      shell("link-resolved", { pendingRuntimeRequest: asks }),
      shell("link-passed-by-message", { pendingRuntimeRequest: asks }),
      shell("link-passed-by-run", { pendingRuntimeRequest: asks }),
      shell("link-over-idle-compaction", { pendingRuntimeRequest: asks }),
      shell("unanswerable", { pendingRuntimeRequest: asks }),
      shell("sign-in", {
        pendingRuntimeRequest: asks,
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", description: "Sign in", needsUserAction: true },
        ],
      }),
      shell("relays-question", {}, "user_input"),
      shell("relays-private", {}, "user_input"),
      shell("relays-question-over-link", {}, "user_input"),
      shell("relays-question-over-secret", {}, "user_input"),
      shell("relays-link-over-question", {}, "user_input"),
      shell("relays-link-resolved", {}, "user_input"),
      shell("approval-and-question", {
        pendingRuntimeRequest: { ...asks, id: approvalId, kind: "command" },
        pendingDecisionCount: 1,
      }),
      shell("approval-over-secret", {
        pendingRuntimeRequest: { ...asks, id: approvalId, kind: "command" },
      }),
      shell("relays-approval", {}, "approval"),
      shell("relays-approval-over-secret", {}, "approval"),
    ];
    const children: Record<string, EnvironmentThreadShell[]> = {
      "relays-question": [shells[0]!],
      "relays-private": [shells[0]!, shells[4]!],
      "relays-question-over-link": [shells[5]!],
      "relays-question-over-secret": [shells[6]!],
      "relays-link-over-question": [shells[7]!],
      "relays-link-resolved": [shells[8]!],
      "relays-approval": [shells[20]!],
      "relays-approval-over-secret": [shells[21]!],
    };
    const inbox = createQuestionInbox(
      registry,
      {
        quietThreadShellsAtom: Atom.make(shells),
        childThreadInputsAtom: (ref) => Atom.make(children[ref.threadId] ?? []),
      },
      {
        pendingRequestsAtom: (ref) =>
          Atom.make(
            ref.threadId === "loading"
              ? null
              : ref.threadId === "just-answered"
                ? { approvals: [], userInputs: [] }
                : ref.threadId === "unanswerable"
                  ? unanswerable
                  : ref.threadId.startsWith("approval-") && ref.threadId !== "approval-and-decision"
                    ? approvable
                    : answerable,
          ),
        quietThreadAtom: (ref) =>
          Atom.make(
            ref.threadId === "just-answered"
              ? {
                  environmentId,
                  projection: {
                    ...projection,
                    runtimeRequests: projection.runtimeRequests.map((request) => ({
                      ...request,
                      status: "resolved" as const,
                    })),
                  },
                }
              : cards[ref.threadId]
                ? { environmentId, projection: cards[ref.threadId]! }
                : null,
          ),
        statusAtom: () => Atom.make("live" as const),
      },
      {
        respondToUserInput: { label: "answer", run: () => Effect.succeed({ sequence: 1 }) },
        dismissUserInput: { label: "dismiss", run: () => Effect.succeed({ sequence: 1 }) },
      },
      () => true,
    );
    const held = registry.get(inbox.held);
    const left = shells
      .map((item) => withoutHeldRequests(item, held))
      .filter(
        (item) =>
          item.hasPendingApprovals ||
          item.hasPendingUserInput ||
          item.pendingSubagentRequest !== null,
      );
    expect(left.map((item) => item.id)).toEqual([
      "approval-and-decision",
      "loading",
      "private",
      "question-over-link",
      "question-over-secret",
      "link-over-question",
      "link-over-idle-compaction",
      "unanswerable",
      "sign-in",
      "relays-private",
      "relays-question-over-link",
      "relays-question-over-secret",
      "relays-link-over-question",
      "approval-over-secret",
      "relays-approval-over-secret",
    ]);
    expect(registry.get(inbox.approvals).map((item) => item.source.id)).toEqual([
      "approval-and-question",
      "approval-over-secret",
    ]);
    expect(left.at(-2)).toMatchObject({ hasPendingApprovals: false, hasPendingUserInput: true });
    expect(left[0]).toMatchObject({
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      pendingDecisionCount: 0,
    });
    inbox.dispose();
    registry.dispose();
  });

  it("keeps the selected question stable and advances past resolved requests before new arrivals", () => {
    const initial = { keys: ["first", "second", "third"], current: "second" };
    const queue = reconcileQuestionQueue(initial, ["incoming", "third", "first", "second"]);
    expect(queue).toEqual({ keys: [...initial.keys, "incoming"], current: "second" });
    expect(reconcileQuestionQueue(queue, ["incoming", "first", "third"]).current).toBe("third");
  });

  it("keeps message responses available after the originating runtime exits", () => {
    expect(projection.providerSessions).toEqual([]);
    expect(derivePendingThreadRequests(projection).userInputs).toEqual([
      {
        requestId,
        createdAt: "2026-06-20T00:00:00.000Z",
        responseCapability: "message",
        responseMode: "message",
        dismissible: true,
        questions: [
          {
            id: "next",
            header: "Next",
            question: "What should happen next?",
            required: true,
            allowCustomAnswer: false,
            multiSelect: false,
            options: [{ label: "Continue", value: "  continue  ", description: "Resume work" }],
          },
        ],
      },
    ]);
  });
});

type QuestionItem = Extract<
  OrchestrationV2ThreadProjection["turnItems"][number],
  { readonly type: "user_input_request" }
>;

describe("question history through exact row replacements", () => {
  const baseItem = {
    threadId: v2Projection.thread.id,
    runId: null,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "running" as const,
    title: null,
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
  };
  const assistantItem = (ordinal: number, text = "Hel") => ({
    ...baseItem,
    id: TurnItemId.make(`assistant-${ordinal}`),
    ordinal,
    type: "assistant_message" as const,
    messageId: MessageId.make(`message-${ordinal}`),
    text,
    streaming: true,
  });
  const localRow = (
    item: OrchestrationV2ThreadProjection["turnItems"][number],
    position: number,
  ) => ({
    item,
    position,
    sourceItemId: item.id,
    sourceThreadId: item.threadId,
    visibility: "local" as const,
  });
  const updated = (
    current: OrchestrationV2ThreadProjection,
    item: OrchestrationV2ThreadProjection["turnItems"][number],
  ) =>
    applyOrchestrationV2ProjectionEvent(current, {
      id: EventId.make(`event-${item.id}`),
      type: "turn-item.updated",
      threadId: current.thread.id,
      occurredAt: v2Now,
      payload: item,
    })!;

  it("matches a full projection through streamed rows, request changes and answers", () => {
    const question = projection.turnItems[0] as QuestionItem;
    const resolved = (answers: Record<string, string>) => ({
      ...projection.runtimeRequests[0]!,
      status: "resolved" as const,
      answers,
    });
    const explicitRequestId = RuntimeRequestId.make("explicit-question");
    const explicitAnswer = {
      requestId: explicitRequestId,
      answers: { next: "Explicit" },
      attachmentsByQuestionId: {},
      questionTextById: { next: "What should happen next?" },
    };
    const unanswered: QuestionItem = {
      ...question,
      id: TurnItemId.make("explicit-question-item"),
      ordinal: 1,
      requestId: explicitRequestId,
    };
    const explicit: QuestionItem = { ...unanswered, questionAnswer: explicitAnswer };
    const explicitRequest = {
      ...resolved({ next: "From request" }),
      id: explicitRequestId,
    };
    const stream = assistantItem(2);
    const inherited = {
      ...localRow({ ...question, id: TurnItemId.make("inherited-question-item") }, 3),
      visibility: "inherited" as const,
      sourceThreadId: ThreadId.make("parent-thread"),
    };
    const turnItems = [question, explicit, stream];
    let current: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      turnItems,
      visibleTurnItems: [...turnItems.map(localRow), inherited],
      runtimeRequests: [projection.runtimeRequests[0]!, explicitRequest],
    };
    const project = createQuestionHistoryProjector();
    const step = (next: OrchestrationV2ThreadProjection) => {
      current = next;
      const result = project(next);
      expect(result).toEqual(createQuestionHistoryProjector()(next));
      return result;
    };
    const answerOf = (rows: ReadonlyArray<{ readonly item: unknown }>, index: number) =>
      (rows[index]!.item as { readonly questionAnswer?: { readonly answers: unknown } })
        .questionAnswer?.answers;

    expect(step(current)).toBe(current.visibleTurnItems);
    expect(step(updated(current, assistantItem(2, "Hello")))).toBe(current.visibleTurnItems);

    // The last duplicate request wins, and every row asking it gets the answer.
    const answered = step({
      ...current,
      runtimeRequests: [
        projection.runtimeRequests[0]!,
        resolved({ next: "Continue" }),
        explicitRequest,
      ],
    });
    expect(answerOf(answered, 0)).toEqual({ next: "Continue" });
    expect(answerOf(answered, 1)).toEqual({ next: "Explicit" });
    expect(answerOf(answered, 3)).toEqual({ next: "Continue" });

    const whileOverlaid = step(updated(current, assistantItem(2, "Hello there")));
    expect(whileOverlaid[0]).toBe(answered[0]);
    expect(whileOverlaid[3]).toBe(answered[3]);
    expect(getProjectionArrayReplacementIndex(answered, whileOverlaid)).toBe(2);

    const changedAnswer = step({
      ...current,
      runtimeRequests: [resolved({ next: "Stop" }), explicitRequest],
    });
    expect(answerOf(changedAnswer, 0)).toEqual({ next: "Stop" });

    const reopened = step({
      ...current,
      runtimeRequests: [projection.runtimeRequests[0]!, explicitRequest],
    });
    expect(reopened).toBe(current.visibleTurnItems);

    // Dropping an explicit answer falls back to its resolved request.
    const restored = step(updated(current, unanswered));
    expect(answerOf(restored, 1)).toEqual({ next: "From request" });

    const retitled: QuestionItem = {
      ...unanswered,
      questions: [{ ...question.questions[0]!, question: "Now what?" }],
    };
    const retitledRows = step(updated(current, retitled));
    expect(retitledRows[1]!.item).toMatchObject({
      questionAnswer: { questionTextById: { next: "Now what?" } },
    });
  });
});

it("loads only child approvals and retains their destination across environments", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const parent = { environmentId: local, threadId: ThreadId.make("parent") };
  const childId = ThreadId.make("child");
  const children = Atom.make(
    [local, remote].map((environmentId) => ({
      ...presentThreadShell(environmentId, v2ThreadShell),
      id: childId,
      title: environmentId,
      hasPendingApprovals: true,
    })),
  );
  const details = Atom.family((key: string) =>
    Atom.make<PendingThreadRequests | null>({
      approvals: [
        {
          requestId: RuntimeRequestId.make(key),
          requestKind: "command",
          createdAt: "2026-10-19T00:00:00Z",
          responseCapability: "live",
        },
      ],
      userInputs: [],
    }),
  );
  const readDetails = vi.fn((ref: ScopedThreadRef) => details(threadKey(ref)));
  const approvalsAtom = createChildThreadApprovalsAtom({
    childThreadInputsAtom: () => children,
    pendingRequestsAtom: readDetails,
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(approvalsAtom(parent));
  const pending = registry.get(approvalsAtom(parent));
  expect(pending.map((entry) => entry.thread)).toEqual(
    [local, remote].map((environmentId) => ({ environmentId, threadId: childId })),
  );
  expect(pending.map((entry) => entry.title)).toEqual(["local", "remote"]);
  registry.set(details(threadKey({ environmentId: remote, threadId: childId })), {
    approvals: [],
    userInputs: [],
  });
  expect(registry.get(approvalsAtom(parent))).toEqual([pending[0]]);
  readDetails.mockClear();
  registry.set(
    children,
    registry
      .get(children)
      .map((child) => ({ ...child, hasPendingApprovals: false, hasPendingUserInput: true })),
  );
  expect(registry.get(approvalsAtom(parent))).toEqual([]);
  expect(readDetails).not.toHaveBeenCalled();
  unmount();
  registry.dispose();
});

it("names the characters of an approval that a screen would not draw", () => {
  const named = (text: string) =>
    approvalTextParts(text)
      .parts.map((part) => (part.named ? `<${part.text}>` : part.text))
      .join("");
  expect(named("echo one\rtwo\r\n\tthree")).toBe("echo one<\\r>two<\\r>\n\tthree");
  expect(named("a\b\u001B[2K\u0000\u007F\u0085\u000B\u000C")).toBe(
    "a<\\b\\e>[2K<U+0000U+007FU+0085U+000BU+000C>",
  );
  expect(named("a b c‮d⁧e​f‍g\u{E0072}")).toBe(
    "a<U+2028>b<U+2029>c<U+202E>d<U+2067>e<U+200B>f<U+200D>g<U+E0072>",
  );
  expect(named("a︀ a\u{E0100} é͏ ㅤ a᠋ ᠎ ؜")).toBe(
    "a<U+FE00> a<U+E0100> é<U+034F> <U+3164> a<U+180B> <U+180E> <U+061C>",
  );
  // Every drawn character stays: plain text, accents, a line feed and a tab.
  const drawn = "git commit -m 'café é 漢字 نمی'\n\tgit push";
  expect(approvalTextParts(drawn).parts).toEqual([{ text: drawn }]);
  expect(approvalTextParts("")).toEqual({
    parts: [],
    tail: [],
    shownLength: 0,
    hiddenLength: 0,
    length: 0,
  });
});

it("shows the beginning and the end of approval text that passes its limit", () => {
  const limit = { length: 8, namedRuns: 2, tailLength: 3, tailNamedRuns: 1 };
  const read = (parts: ReadonlyArray<{ text: string; named?: true }>) =>
    parts.map((part) => (part.named ? `<${part.text}>` : part.text)).join("");
  const scan = (text: string) => {
    const { parts, tail, hiddenLength } = approvalTextParts(text, limit);
    return [read(parts), hiddenLength, read(tail)];
  };
  // Under the limit or at it, all of the text.
  expect(scan("abcdefg")).toEqual(["abcdefg", 0, ""]);
  expect(scan("abcdefgh")).toEqual(["abcdefgh", 0, ""]);
  expect(scan("a\r\rb\rc")).toEqual(["a<\\r\\r>b<\\r>c", 0, ""]);
  // Over it, the beginning and the end, which together are as long as the limit.
  expect(scan("abcdefghi")).toEqual(["abcde", 1, "ghi"]);
  expect(scan("abcdefghijklmnop sh x")).toEqual(["abcde", 13, "h x"]);
  // Neither cut falls inside a code point.
  expect(scan("abcd\u{1F469}fgh")).toEqual(["abcd", 2, "fgh"]);
  expect(scan("abcdefg\u{1F469}h")).toEqual(["abcde", 2, "\u{1F469}h"]);
  expect(scan("abcdef\u{1F469}hi")).toEqual(["abcde", 3, "hi"]);
  // Characters in the end are named like those in the beginning, and its runs are the last ones.
  expect(scan("abcdefg\r‮")).toEqual(["abcde", 1, "g<\\rU+202E>"]);
  expect(scan("abcdefg\ra\r")).toEqual(["abcde", 3, "a<\\r>"]);
  // Past the runs of the beginning, the text up to the next run and then the end.
  expect(scan("\ra\rb\rcde")).toEqual(["<\\r>a<\\r>b", 1, "cde"]);
  // An end that starts where the beginning stopped leaves nothing out, so the text is whole.
  expect(scan("a\rb\rc\rd")).toEqual(["a<\\r>b<\\r>c<\\r>d", 0, ""]);

  // Whatever the length, the two parts are the two ends of the text and no code point is split.
  const unit = "a\u{1F469}bc\u{1F4BB}";
  for (let length = 0; length <= 3 * unit.length; length += 1) {
    const text = unit
      .repeat(3)
      .slice(0, length)
      .replace(/[\uD800-\uDBFF]$/, "");
    const { parts, tail, shownLength, hiddenLength } = approvalTextParts(text, limit);
    expect(read(parts)).toBe(text.slice(0, shownLength));
    expect(read(tail)).toBe(hiddenLength > 0 ? text.slice(shownLength + hiddenLength) : "");
    expect(hiddenLength > 0).toBe(text.length > limit.length);
    expect(`${read(parts)}|${read(tail)}`).not.toMatch(/\p{Cs}/u);
  }
});

it("offers an access request to a session with its permissions, in words it knows", () => {
  const approval = (action: string, field: string) => ({
    requestId: RuntimeRequestId.make("access"),
    requestKind: "mcp-elicitation" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    detail: "Allow the agent to water the plants, once?\nthread: Garden",
    accessRequest: { action, scopes: [], values: [{ field, value: "full-access" }] },
    responseCapability: "live" as const,
  });
  const allowed = accessRequestView(approval("thread-send", "runtimeMode"), true)!;
  expect(allowed.rows).toEqual([{ label: "Access mode", code: "Full access" }]);
  expect(allowed.options.map(({ decision }) => decision)).toEqual(["decline", "accept"]);
  const replaced = accessRequestView(
    approval("project-update", "current.script.runOnSettle"),
    true,
  )!;
  expect(replaced.rows[0]?.label).toBe(
    "Current value: Run in the thread's worktree when the thread is finished",
  );
  // From a newer server. An inherited property is not a name this client knows.
  const unknown = accessRequestView(approval("constructor", "toString"), false)!;
  expect(unknown.question).toBe("Allow the agent to water the plants, once?");
  expect(unknown.rows).toEqual([{ label: "toString", code: "full-access" }]);
  expect(unknown.options.map(({ decision }) => decision)).toEqual(["decline"]);
});

describe("what the transcript waits on", () => {
  const run = RunId.make("run-1");
  const approval = (id: string, extra: Partial<ThreadPendingApproval> = {}) =>
    ({
      requestId: RuntimeRequestId.make(id),
      requestKind: "command",
      createdAt: "2026-01-01T00:00:00.000Z",
      responseCapability: "live",
      runId: run,
      ...extra,
    }) satisfies ThreadPendingApproval;
  const question = (id: string, responseMode?: "message") => ({
    requestId: RuntimeRequestId.make(id),
    createdAt: "2026-01-01T00:00:00.000Z",
    questions: [],
    responseCapability: responseMode === "message" ? ("message" as const) : ("live" as const),
    dismissible: responseMode === "message",
    ...(responseMode ? { responseMode } : {}),
  });
  const wait = (
    approvals: ReadonlyArray<ThreadPendingApproval>,
    userInputs: ReadonlyArray<ReturnType<typeof question>>,
    secretCards: Parameters<typeof deriveTranscriptWait>[0]["secretCards"] = [],
  ) => deriveTranscriptWait({ requests: { approvals, userInputs }, runId: run, secretCards });

  it("keeps the timer for a decision the agent does not wait on", () => {
    expect(wait([], [question("decision", "message")])).toBeNull();
  });

  it("finds a blocking question behind an earlier one the agent did not wait on", () => {
    expect(wait([], [question("async", "message"), question("blocking")])).toEqual({
      kind: "input",
      requestId: "blocking",
    });
  });

  it("counts a secret card the working run waits on, even behind an earlier question", () => {
    const secret = { id: "secret", runId: run };
    const old = { id: "old", runId: RunId.make("run-0") };
    expect(wait([], [], [old, secret])).toEqual({ kind: "input", requestId: "secret" });
    expect(wait([], [question("async", "message")], [secret])).toEqual({
      kind: "input",
      requestId: "secret",
    });
    expect(wait([approval("background", { runId: null })], [], [old])).toBeNull();
  });

  it("ignores an approval that another run, no run or an unknown run asked for", () => {
    expect(wait([approval("background", { runId: null })], [])).toBeNull();
    expect(wait([approval("other", { runId: RunId.make("run-0") })], [])).toBeNull();
    const { runId: _, ...unloaded } = approval("unloaded");
    expect(wait([unloaded], [])).toBeNull();
    expect(wait([approval("background", { runId: null }), approval("mine")], [])).toEqual({
      kind: "approval",
      requestId: "mine",
    });
  });

  it("names the command each approval holds, not whichever runs", () => {
    const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const row = (id: string, nativeId: string) => ({
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: run,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: {
        driver: ProviderDriverKind.make("codex"),
        nativeId,
        strength: "strong" as const,
      },
      parentItemId: null,
      ordinal: 0,
      title: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
    });
    const command = (id: string, input: string) => ({
      ...row(id, id),
      type: "command_execution" as const,
      status: "running" as const,
      input,
    });
    // Requests below are named `request-<id>`; an approval with only that id names no command.
    const card = (id: string, nativeId: string, prompt: string) => ({
      ...row(`card-${id}`, nativeId),
      type: "approval_request" as const,
      status: "waiting" as const,
      requestId: RuntimeRequestId.make(id),
      requestKind: "command" as const,
      prompt,
    });
    const held = (
      turnItems: Parameters<typeof deriveTranscriptHolds>[0]["turnItems"],
      kind: "command" | "file-change" = "command",
    ) =>
      deriveTranscriptHolds({
        turnItems,
        runtimeRequests: turnItems.flatMap((item) =>
          item.type === "approval_request"
            ? [
                {
                  id: item.requestId,
                  nodeId: NodeId.make(item.requestId),
                  providerTurnId: null,
                  nativeRequestRef: {
                    driver: ProviderDriverKind.make("codex"),
                    nativeId: `request-${item.requestId}`,
                    strength: "strong" as const,
                  },
                  kind,
                  status: "pending" as const,
                  responseCapability: { type: "not_resumable" as const, reason: "test" },
                  createdAt: at,
                  resolvedAt: null,
                },
              ]
            : [],
        ),
      }).heldCommandIds;
    const build = command("build", "pnpm build");
    const lint = command("lint", "pnpm lint");
    expect(held([build, lint, card("a", "build", "Build the app")])).toEqual(["build"]);
    expect(held([build, lint, card("a", "build", "")], "file-change")).toEqual([]);
    // A provider whose approval has only its own id.
    expect(held([build, lint, card("a", "request-a", "pnpm lint")])).toEqual(["lint"]);
    // The id of a command elsewhere, such as in a subagent, holds nothing here.
    expect(held([lint, card("a", "elsewhere", "pnpm lint")])).toEqual([]);
    const acp = card("a", "request-a", "pnpm lint");
    expect(
      held([lint, { ...acp, nativeItemRef: { ...acp.nativeItemRef, strength: "weak" } }]),
    ).toEqual([]);
    // An agent can reuse a native id in a later run.
    const older = { ...command("older", "sleep 9"), runId: RunId.make("older") };
    const reused = { ...older, nativeItemRef: build.nativeItemRef };
    expect(held([reused, build, card("a", "build", "")])).toEqual(["build"]);
    expect(
      held([lint, command("again", "pnpm lint"), card("a", "request-a", "pnpm lint")]),
    ).toEqual([]);
  });
});
