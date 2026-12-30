import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  EventId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  type NodeId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import { isLaunchCompletion, withMessageReferences } from "./NotificationMailbox.ts";
import { EDIT_CHANGED_MESSAGE } from "@t3tools/shared/sentMessageEdit";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { correctionNotice, makeEditCheck } from "./sentMessageEdit.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const INTERRUPT_CONFIRMATION_TIMEOUT = "2 seconds";

export class ProviderTurnControlError extends Schema.TaggedError<ProviderTurnControlError>()(
  "ProviderTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    providerTurnId: ProviderTurnId,
    turnCompleted: Schema.optional(Schema.Boolean),
    steerDeclined: Schema.optional(Schema.Boolean),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnControlError = Schema.is(ProviderTurnControlError);

interface NativeSubagentRelayRequest {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly nativeTaskId: string;
  readonly startedAt: string;
  readonly messageId: MessageId;
}

export interface ProviderTurnControlServiceV2Shape {
  readonly relayNativeSubagentMessage?: (
    input: NativeSubagentRelayRequest,
  ) => Effect.Effect<void, EventSink.EventSinkV2Error | ProjectionStore.ProjectionStoreV2Error>;
  readonly interrupt: (input: {
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<
    void | ProviderAdapter.ProviderAdapterSubagentOutcome,
    ProviderTurnControlError
  >;
  readonly steer: (input: {
    readonly correctionAttempt?: number;
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly messageId: MessageId;
    readonly modelSelection?: ModelSelection;
  }) => Effect.Effect<void, ProviderTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  }) => Effect.Effect<void, ProviderTurnControlError>;
}

export class ProviderTurnControlServiceV2 extends Context.Service<
  ProviderTurnControlServiceV2,
  ProviderTurnControlServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnControlService/ProviderTurnControlServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnControlServiceV2,
  never,
  | EventSink.EventSinkV2
  | ThreadCommandExecutor.ThreadCommandExecutor
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
> = Layer.effect(
  ProviderTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const checkEdit = yield* makeEditCheck;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;

    const load = Effect.fn("ProviderTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: ProviderSessionId;
      readonly replacementProviderSessionId?: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const { providerThread, providerTurn } = context;
      const targetsRecordedSession = providerThread?.providerSessionId === input.providerSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementProviderSessionId !== undefined &&
        providerThread?.providerSessionId === input.replacementProviderSessionId;
      if (
        providerThread === undefined ||
        providerTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        providerTurn.providerThreadId !== providerThread.id
      ) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: "The recorded provider execution target is no longer valid.",
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptProviderThread = targetsRecordedSession
        ? providerThread
        : { ...providerThread, providerSessionId: input.providerSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === providerTurn.runAttemptId;
      if (providerTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
            turnCompleted: providerTurn.status === "completed",
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          providerThread: interruptProviderThread,
          providerTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.providerSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              providerSessionId: input.providerSessionId,
              providerTurnId: input.providerTurnId,
              providerTurnStatus: providerTurn.status,
            },
          );
          return {
            context,
            providerThread: interruptProviderThread,
            providerTurn,
            session: Option.none(),
          };
        }
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: `Provider session ${input.providerSessionId} is not active.`,
        });
      }
      return { context, providerThread: interruptProviderThread, providerTurn, session };
    });

    const quiescence = yield* Quiescence;

    const awaitSettled = Effect.fn("ProviderTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionProviderControlTarget,
    ) {
      const isSettled = projections
        .getProviderControlContext(threadId, target)
        .pipe(
          Effect.map(
            ({ providerTurn, attempt }) =>
              providerTurn?.status !== "running" && attempt?.status !== "running",
          ),
        );
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      if (yield* isSettled) return;
      yield* quiescence.waiting(
        eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" || event.type === "run-attempt.updated",
          ),
          Stream.mapEffect(() => isSettled),
          Stream.takeUntil((settled) => settled),
          Stream.runDrain,
        ),
      );
    });

    const relayNativeSubagentMessage = Effect.fn(
      "ProviderTurnControlService.relayNativeSubagentMessage",
    )(function* (input: NativeSubagentRelayRequest) {
      const child = yield* projections
        .getThreadRecords(input.threadId, ["nativeSubagentMessages"])
        .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
      const pending = child?.nativeSubagentMessages?.find(
        (message) => message.id === input.messageId,
      );
      if (pending?.status !== "pending") return;
      const unavailable = "The selected Claude worker's parent session is no longer available.";
      const relay = Effect.gen(function* () {
        if (child?.thread.archivedAt != null || child?.thread.deletedAt != null) return unavailable;
        const parent = yield* projections.getThreadRecords(input.parentThreadId, [
          "providerThreads",
        ]);
        const providerThread = parent.providerThreads.find(
          (thread) => thread.id === input.providerThreadId,
        );
        const session = yield* sessions.get(input.providerSessionId);
        if (
          parent.thread.archivedAt !== null ||
          parent.thread.deletedAt !== null ||
          (providerThread?.status !== "active" && providerThread?.status !== "idle") ||
          parent.thread.activeProviderThreadId !== providerThread.id ||
          providerThread.providerSessionId !== input.providerSessionId ||
          Option.isNone(session) ||
          session.value.instanceId !== providerThread.providerInstanceId ||
          session.value.driver !== providerThread.driver ||
          session.value.sendNativeSubagentMessage === undefined
        )
          return unavailable;
        yield* session.value.sendNativeSubagentMessage({
          providerThread,
          nativeTaskId: input.nativeTaskId,
          childThreadId: input.threadId,
          startedAt: DateTime.makeUnsafe(input.startedAt),
          messageId: pending.id,
          text: pending.text,
        });
        return null;
      });
      const error = yield* relay.pipe(
        Effect.orElseSucceed(
          () => "Claude did not confirm that it queued the message for this worker.",
        ),
      );
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            type: "native-subagent-message.updated",
            id: EventId.make(`native-subagent-message:${input.threadId}:${pending.id}:settled`),
            threadId: input.threadId,
            occurredAt: now,
            payload: {
              ...pending,
              updatedAt: now,
              status: error === null ? "queued" : "failed",
              error,
            },
          },
        ],
      });
    });

    return ProviderTurnControlServiceV2.of({
      relayNativeSubagentMessage,
      applyModelSelection: Effect.fn("ProviderTurnControlService.applyModelSelection")(
        function* (input) {
          const { providerThread, providerTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            providerThread?.id !== input.providerThreadId ||
            providerThread.providerSessionId !== input.providerSessionId ||
            providerTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            providerThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("ProviderTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(input.threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === thread.activeProviderThreadId,
        );
        if (!providerThread?.providerSessionId) return;
        const session = yield* sessions.get(providerThread.providerSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ providerThread, title: input.title });
      }),
      interrupt: Effect.fn("ProviderTurnControlService.interrupt")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "interrupt" });
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            if (input.subagent !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              providerThread: loaded.providerThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              requestRuntimeRestart: true,
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      providerTurnId: input.providerTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
            );
          if (loaded.providerTurn.status === "running") {
            // Let native terminal ingestion finalize the attempt before the Stop follow-up repairs it.
            const { runAttemptId } = loaded.providerTurn;
            yield* awaitSettled(input.threadId, {
              providerThreadId: input.providerThreadId,
              providerTurnId: input.providerTurnId,
              ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
            }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("ProviderTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.providerTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: input.providerTurnId,
                },
              );
            }
            return;
          }

          yield* loaded.session.value.interruptTurn({
            providerThread: loaded.providerThread,
            providerTurnId: loaded.providerTurn.id,
          });

          const settled = yield* awaitSettled(input.threadId, {
            providerThreadId: input.providerThreadId,
            providerTurnId: input.providerTurnId,
            attemptId: input.interruptedAttemptId,
          }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          if (Option.isSome(settled)) return;
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "restart",
            providerTurnId: input.providerTurnId,
            cause: `Provider turn ${input.providerTurnId} did not terminalize before restart.`,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("ProviderTurnControlService.steer")(
        function* (input) {
          let offered = false;
          let expectsReceipt = false;
          const offer = Effect.gen(function* () {
            const context = yield* projections.getProviderControlContext(input.threadId, input);
            const ownership = context.message?.delegatedCompletion;
            if (ownership !== undefined) {
              const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
                runIds: [ownership.parentRunId],
              });
              const cohort = projection.runs.find(
                (run) => run.id === ownership.parentRunId,
              )?.delegatedCompletion;
              if (
                cohort?.disposition !== "open" ||
                cohort.delivery?.messageId !== input.messageId ||
                cohort.delivery.generation !== ownership.generation ||
                cohort.delivery.taskIds.length === 0
              )
                return;
            }
            const loaded = yield* load({ ...input, operation: "steer" });
            if (Option.isNone(loaded.session)) return;
            const { message: storedMessage, run } = loaded.context;
            if (storedMessage === undefined || run === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: "The persisted steering message or target run is missing.",
              });
            }
            const message = withMessageReferences(storedMessage, loaded.session.value, false);
            const appContext = yield* McpAppModelContext.forProvider(
              mcpAppModelContext,
              input.threadId,
            );
            const edit = storedMessage.sentMessageEdit;
            if (
              (input.correctionAttempt !== undefined) !== (edit !== undefined) ||
              (edit &&
                (!loaded.session.value.providerSession.capabilities.turns
                  .supportsTargetedSteering ||
                  edit.delivery.kind !== "steer" ||
                  edit.delivery.providerTurnId !== input.providerTurnId ||
                  !(yield* threadCommands.withLock(
                    input.threadId,
                    checkEdit(input.threadId, edit, { kind: "steer" }),
                  ))))
            ) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: EDIT_CHANGED_MESSAGE,
              });
            }
            expectsReceipt = loaded.session.value.reportsSteerAcceptance === true;
            offered = true;
            yield* loaded.session.value
              .steerTurn({
                ...(edit ? { exactProviderTurn: true as const } : {}),
                threadId: input.threadId,
                runId: run.id,
                providerThread: loaded.providerThread,
                providerTurnId: loaded.providerTurn.id,
                ...(input.modelSelection === undefined
                  ? {}
                  : { modelSelection: input.modelSelection }),
                ...(appContext.length === 0 ? {} : { appContext }),
                ...(isLaunchCompletion(storedMessage) ? { requeuedIfUnread: true } : {}),
                message: {
                  messageId: message.id,
                  text: withMessageSenderNote(
                    message,
                    projectComposerContextForProvider({
                      text: message.text,
                      records: message.context?.records ?? [],
                    }),
                  ),
                  attachments: message.attachments,
                  createdBy: message.createdBy,
                  creationSource: message.creationSource,
                  ...(message.delegatedCompletion === undefined
                    ? {}
                    : { delegatedCompletion: message.delegatedCompletion }),
                  ...(message.scheduledTaskId === undefined
                    ? {}
                    : { scheduledTaskId: message.scheduledTaskId }),
                  ...(message.senderThreadId === undefined
                    ? {}
                    : { senderThreadId: message.senderThreadId }),
                },
              })
              .pipe(
                Effect.catchTags({
                  ProviderAdapterSteerDeclinedError: (cause) =>
                    Effect.fail(
                      new ProviderTurnControlError({
                        threadId: input.threadId,
                        operation: "steer",
                        providerTurnId: input.providerTurnId,
                        steerDeclined: true,
                        cause,
                      }),
                    ),
                }),
                Effect.catch((cause) =>
                  Effect.gen(function* () {
                    if (isProviderTurnControlError(cause)) return yield* cause;
                    const current = yield* projections.getProviderControlContext(
                      input.threadId,
                      input,
                    );
                    const status = current.providerTurn?.status;
                    return yield* new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      turnCompleted: status === "completed",
                      cause,
                    });
                  }),
                ),
              );
          });
          if (input.correctionAttempt === undefined) return yield* offer;
          // The outbox increments attemptCount durably before execution. After a crash or
          // a failed receipt write we may only reconcile, never make a second native offer.
          const result = input.correctionAttempt === 1 ? yield* Effect.result(offer) : undefined;
          if (result?._tag === "Success" && expectsReceipt) return;
          const failure =
            result === undefined
              ? ("unconfirmed" as const)
              : !offered
                ? ("declined" as const)
                : result._tag === "Success"
                  ? undefined
                  : isProviderTurnControlError(result.failure) && result.failure.steerDeclined
                    ? ("declined" as const)
                    : ("unconfirmed" as const);
          yield* threadCommands.withLock(
            input.threadId,
            Effect.gen(function* () {
              const { turnItems } = yield* projections.getThreadRecords(
                input.threadId,
                ["turnItems"],
                {
                  firstUserMessageItemForMessageId: input.messageId,
                },
              );
              const item = turnItems[0];
              if (item?.type !== "user_message" || !item.correctionOf || item.status !== "pending")
                return;
              const now = yield* DateTime.now;
              const base = {
                type: "turn-item.updated" as const,
                threadId: input.threadId,
                occurredAt: now,
                ...(item.runId === null ? {} : { runId: item.runId }),
                ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              };
              yield* eventSink.write({
                onlyIf: projections.getTurnItem({ threadId: input.threadId, itemId: item.id }).pipe(
                  Effect.map((current) => current?.status === "pending"),
                  Effect.orDie,
                ),
                events: [
                  {
                    ...base,
                    id: EventId.make(`correction:${item.messageId}:receipt`),
                    payload: {
                      ...item,
                      completedAt: now,
                      updatedAt: now,
                      status: failure ? "cancelled" : "completed",
                      ...(failure ? { correctionFailure: failure } : {}),
                    },
                  },
                  ...(failure
                    ? [
                        {
                          ...base,
                          id: EventId.make(`correction:${item.messageId}:notice`),
                          payload: correctionNotice(item, failure, now),
                        },
                      ]
                    : []),
                ],
              });
            }),
          );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
