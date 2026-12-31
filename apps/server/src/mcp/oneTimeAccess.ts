import {
  ACCESS_REQUEST_WAIT_MS,
  hashToolInput,
} from "@t3tools/provider-core/server/McpProviderSessions";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { callerLinkOrigin } from "./linkOrigin.ts";
import * as McpClientInput from "./McpClientInput.ts";
import type { Caller, CallerLimits } from "./threadAccess.ts";
import { type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  ACCESS_HIDDEN_CHARACTER,
  hasAccessEscape,
  isRuntimeModeAbove,
  type ProviderApprovalAccessRequest,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type RunId } from "@t3tools/contracts/baseSchemas";

/**
 * Set around the one call a person allowed above its chat's access. `limits` is what that call may
 * reach, read where the caller's own limits are, so every later check still runs, against these.
 * `files` are the digests of the files the person allowed it to send, in the call's order.
 * `settings` lets it change this environment, in the turn that asked and no later one.
 */
export const OneTimeAccess = Context.Reference<
  | { readonly settings: RunId }
  | { readonly limits: CallerLimits; readonly files?: ReadonlyArray<string> | undefined }
  | undefined
>("t3/mcp/OneTimeAccess", { defaultValue: () => undefined });

export const limitsForCall = (limits: CallerLimits) =>
  Effect.map(OneTimeAccess, (access) =>
    access !== undefined && "limits" in access ? access.limits : limits,
  );

/** The tool a handler runs for. Approvals are bound to it, so none can be asked for without it. */
export const CallingTool = Context.Reference<string | undefined>("t3/mcp/CallingTool", {
  defaultValue: () => undefined,
});

type ShownValue = ProviderApprovalAccessRequest["values"][number];
export type AccessValue = ShownValue & {
  /** Keep the original size limits when a structured value replaces several rows. */
  readonly expanded?: ReadonlyArray<ShownValue>;
};

export interface AccessDescription {
  readonly action: keyof typeof QUESTIONS;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly values: ReadonlyArray<AccessValue>;
  /** State of the target the card does not show. An approval ends when it changes. */
  readonly bound?: unknown;
  /** Digests of the files the call carries, in its order. It may send no other bytes. */
  readonly files?: ReadonlyArray<string> | undefined;
  /** The modes of the chat the call sends into, when it names none itself. It may reach no further. */
  readonly limits?: CallerLimits;
}

// Clients translate these by action; this English goes to clients that do not know the action.
const QUESTIONS = {
  "project-create": "add a project",
  "project-update": "change a project's settings",
  "project-delete": "delete a project",
  "project-clone": "clone a repository",
  "sandbox-run": "run a job in a CCloud sandbox",
  "preferences-update": "change this environment's preferences",
  "theme-set": "change the app theme",
  "scheduled-task-run": "run a scheduled task now",
  "thread-send": "send a message to a chat with broader access",
  "thread-interrupt": "stop work in a chat with broader access",
  "thread-change": "change a chat with broader access",
  "pull-request-link": "link pull requests to a chat with broader access",
  "pull-request-unlink": "remove pull request links from a chat with broader access",
  "pull-request-unwatch": "stop a chat with broader access from watching a pull request",
  "issue-link": "link an issue to a chat with broader access",
  "issue-unlink": "remove an issue link from a chat with broader access",
} as const;

const fieldsAsText = (field: string, value: unknown): ReadonlyArray<ShownValue> => {
  if (value === undefined) return [];
  if (Predicate.isObject(value) && !Array.isArray(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, entry]) => fieldsAsText(`${field}.${key}`, entry));
  }
  return [{ field, value: typeof value === "string" ? value : JSON.stringify(value) }];
};

/** Arbitrary schema keys can contain dots and any JSON value, including a string like "false". */
export const accessValues = (
  params: object,
  shownElsewhere: ReadonlyArray<string> = [],
): ReadonlyArray<AccessValue> =>
  Object.entries(params).flatMap(([field, value]): ReadonlyArray<AccessValue> => {
    if (value === undefined || shownElsewhere.includes(field)) return [];
    const expanded = fieldsAsText(field, value);
    return field === "outputSchema"
      ? [{ field, value: JSON.stringify(value), expanded }]
      : expanded;
  });

export const threadValues = (
  target: Pick<OrchestrationV2ThreadShell, "id" | "title" | "runtimeMode">,
): ReadonlyArray<AccessValue> => [
  { field: "thread", name: target.title, value: target.id },
  { field: "runtimeMode", value: target.runtimeMode },
];

// A person allows only what the card shows whole. Cards cut a text past 100,000 characters.
const MAX_SHOWN_LENGTH = 20_000;
const MAX_SHOWN_VALUES = 100;
/** Covers the time an answer given in the last second takes to come back. */
const ANSWER_GRACE_MS = 60 * 1_000;

// Characters that hide or reorder what stands beside them, so a command reads as it will run. The
// first group keeps the joiners and selectors that only form an emoji.
const PICTURE = String.raw`(?=\p{Emoji})\p{Extended_Pictographic}`;
const UNSEEN = new RegExp(
  [
    String.raw`((?<=${PICTURE}\ufe0f?|\p{Emoji_Modifier_Base}\p{Emoji_Modifier})\u200d(?=${PICTURE})`,
    String.raw`(?<=${PICTURE})\ufe0f|(?<=[0-9#*])\ufe0f(?=\u20e3))`,
    ACCESS_HIDDEN_CHARACTER.source,
  ].join("|"),
  "gu",
);
const visible = (text: string) =>
  text.replace(
    UNSEEN,
    (char: string, emoji: string | undefined) =>
      emoji ?? `\\u{${char.codePointAt(0)!.toString(16).padStart(4, "0")}}`,
  );

const KEY = "one-time-access";
const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const STATE = /^([0-9a-f]{64}) asked=(\d+)$/;

/**
 * A reply this call brings back from an earlier one. Read before anything else: a "no" holds even
 * if the chat's access was raised meanwhile.
 */
const repliedDigest = Effect.fnUntraced(function* () {
  const reply = yield* McpClientInput.answered(KEY);
  if (reply === undefined) return undefined;
  return yield* approvedDigest(reply.state, reply.answer);
});

const approvedDigest = Effect.fnUntraced(function* (
  state: string,
  answer: Exclude<McpClientInput.Approval, "asked" | "unavailable">,
) {
  const asked = STATE.exec(state);
  const waited = asked === null ? 0 : (yield* Clock.currentTimeMillis) - Number(asked[2]);
  if (answer === "declined") {
    return yield* refused(
      waited >= ACCESS_REQUEST_WAIT_MS
        ? "Nobody answered the request for this call within 30 minutes, so it closed and nothing changed. Do not wait on it. Continue without it, or tell the user what you need."
        : "The user did not allow this call, and nothing changed. Do not ask for it again or work around it. Continue without it, or ask the user what they want.",
    );
  }
  if (
    answer === "unconfirmed" ||
    asked === null ||
    waited > ACCESS_REQUEST_WAIT_MS + ANSWER_GRACE_MS
  ) {
    return yield* refused(
      "CCode has no current approval from the user for this call, and nothing changed. Calling again asks them.",
    );
  }
  return asked[1];
});

/**
 * Nobody is expected to watch work a schedule started, so it never waits for an answer. Such work
 * includes what the scheduled run delegated, the turn that wakes it when that ends, and a turn
 * continued after a restart.
 */
const startedBySchedule = Effect.fnUntraced(function* ({ caller, threads }: Caller, runId: RunId) {
  let thread = caller!;
  let current = runId;
  const seen = new Set<RunId>();
  return yield* Effect.gen(function* () {
    while (!seen.has(current)) {
      seen.add(current);
      const { runs } = yield* threads.getThreadRecords(thread.id, ["runs"], { runIds: [current] });
      const run = runs.find(({ id }) => id === current);
      if (run === undefined) return true;
      const message = (yield* threads.getMessagesById(thread.id, [run.userMessageId])).get(
        run.userMessageId,
      );
      if (message?.scheduledTaskId !== undefined) return true;
      const earlier = run.restartContinuationOfRunId ?? message?.delegatedCompletion?.parentRunId;
      if (earlier !== undefined) {
        current = earlier;
        continue;
      }
      const { parentThreadId, relationshipToParent } = thread.lineage;
      if (
        relationshipToParent !== "subagent" ||
        parentThreadId === null ||
        message?.senderThreadId !== parentThreadId
      )
        return false;
      const { subagents } = yield* threads.getThreadRecords(parentThreadId, ["subagents"]);
      const delegated = subagents.find(({ childThreadId }) => childThreadId === thread.id);
      const parent = yield* threads.getThreadShell(parentThreadId);
      if (parent === null || delegated === undefined || delegated.runId === null) return true;
      thread = parent;
      current = delegated.runId;
    }
    return true;
  }).pipe(Effect.orElseSucceed(() => true));
});

/**
 * Runs a call its chat's access refuses once a person allows it in the app, and only it: the
 * answer is bound to the tool, its exact input, what the card showed, the target's state and the
 * turn that asked. `attempt` resolves the call as it stands now. It runs again after the answer,
 * so a stopped turn, a lowered mode or a target that changed meanwhile is refused.
 */
export const once = Effect.fn("mcp.oneTimeAccess")(function* <A, E, R, E2, R2, R3>(
  params: unknown,
  attempt: Effect.Effect<
    | { readonly allowed: Effect.Effect<A, E, R> }
    | {
        readonly allowed?: undefined;
        readonly refusal: OrchestratorMcpFailure;
        readonly caller: Caller;
        /** The broadest mode the call reaches. An administrator's ceiling below it stays a refusal. */
        readonly reach: RuntimeMode;
        readonly describe: Effect.Effect<AccessDescription, E2, R3>;
        readonly approved: (
          runId: RunId,
          limits: CallerLimits | undefined,
          files: ReadonlyArray<string> | undefined,
        ) => Effect.Effect<A, E, R>;
      },
    E2,
    R2
  >,
) {
  const tool = yield* CallingTool;
  let approved = yield* repliedDigest();
  for (;;) {
    const call = yield* attempt;
    if (call.allowed !== undefined) return yield* call.allowed;
    const { caller, refusal } = call;
    const runId = caller.caller?.activeRunId ?? null;
    // Only a person's own chat asks: in default mode, below no administrator ceiling, not for a link.
    if (
      tool === undefined ||
      runId === null ||
      caller.scope.client !== undefined ||
      caller.limits.interactionMode !== "default" ||
      callerLinkOrigin(caller) !== undefined ||
      isRuntimeModeAbove(call.reach, caller.scope.runtimeModeCeiling ?? "full-access") ||
      !(yield* McpClientInput.canAskForOneTimeAccess)
    ) {
      return yield* refusal;
    }
    if (yield* startedBySchedule(caller, runId)) {
      return yield* refused(
        `${refusal.message} A scheduled run does not wait for the user to allow a call.`,
      );
    }
    const { action, scopes, bound, files, limits, ...described } = yield* call.describe;
    let shown = 0;
    let count = 0;
    // The tool is always shown, so no two tools share a card.
    const values = [...described.values, { field: "tool", value: tool }].map(
      ({ field, name, value, expanded }: AccessValue) => {
        const text = visible(value);
        const key = visible(field);
        const title = name === undefined ? undefined : visible(name);
        count += Math.max(1, expanded?.length ?? 1);
        shown += Math.max(
          key.length + (title?.length ?? 0) + text.length,
          expanded?.reduce(
            (total, item) => total + visible(item.field).length + visible(item.value).length,
            0,
          ) ?? 0,
        );
        return {
          field: key,
          ...(title === undefined ? {} : { name: title }),
          value: text,
          // A literal escape and a control can look identical. The client never has to guess.
          ...(hasAccessEscape(key) ? { originalField: field } : {}),
          ...(title !== undefined && hasAccessEscape(title) ? { originalName: name } : {}),
          ...(hasAccessEscape(text) ? { originalValue: value } : {}),
        };
      },
    );
    const digest = hashToolInput({
      tool,
      params,
      action,
      scopes,
      values,
      bound,
      files,
      reaches: limits,
      runId,
      limits: caller.limits,
      reach: call.reach,
    });
    if (approved !== undefined) {
      if (approved === digest) return yield* call.approved(runId, limits, files);
      return yield* refused(
        "The call or what it changes is not what the user was shown any more, so nothing changed. Check the current state and call again to ask them.",
      );
    }
    if (shown > MAX_SHOWN_LENGTH || count > MAX_SHOWN_VALUES) {
      return yield* refused(
        `${refusal.message} This call is too large to show the user whole, so they cannot allow it once.`,
      );
    }
    const state = `${digest} asked=${yield* Clock.currentTimeMillis}`;
    const answer = yield* McpClientInput.askApproval({
      key: KEY,
      state,
      // The adapters match an answer to its request by this text, so two equal calls waiting at
      // once need different texts or one answer would allow both.
      message: [
        `Allow the agent to ${QUESTIONS[action]}, once?`,
        ...values.map(({ field, name, value }) =>
          // Indented, so no value can pass for another field's line.
          `${field}: ${name === undefined ? "" : `${name}: `}${value}`.replaceAll("\n", "\n  "),
        ),
        "This allows one call with exactly these values. The chat's access stays the same.",
        `Request ${(yield* randomUuidV4).slice(0, 8)}`,
      ].join("\n"),
      accessRequest: { action, scopes, values },
    });
    if (answer === "unavailable") return yield* refusal;
    // Never read: the question is this call's answer.
    if (answer === "asked") return yield* refused("Waiting for the user.");
    approved = yield* approvedDigest(state, answer);
  }
});
