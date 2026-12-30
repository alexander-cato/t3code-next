import {
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionScanError,
  AgentSessionSource,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
  type AgentSessionImportSource,
} from "@t3tools/contracts/agentSessions";
import {
  EventId,
  ProjectId,
  ThreadId,
  TurnItemId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
} from "@t3tools/contracts/providerPolicy";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
// Keeps each IN (?) query below SQLite's 32,766 bound-parameter limit.
const THREAD_METADATA_BATCH_SIZE = 10_000;
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ImportSkipReason =
  | AgentSessionScanner.AgentSessionSkipReason
  | "thread-diverged"
  | "thread-deleting"
  | "failed";

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

class NativeHistoryUnsupportedError extends Schema.TaggedError<NativeHistoryUnsupportedError>()(
  "NativeHistoryUnsupportedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `The agent of thread '${this.threadId}' cannot load its native session's history.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

const LEGACY_HISTORY_LIMIT = 200;
const FULL_HISTORY_BATCH_MESSAGES = 32;
const FULL_HISTORY_BATCH_BYTES = 1024 * 1024;

const messageSlot = (index: number, full = false) =>
  (full ? "full:" : "") + String(index).padStart(full ? 12 : 6, "0");

const importedMessageId = (threadId: ThreadId, index: number, full = false) =>
  MessageId.make(`${threadId}:${messageSlot(index, full)}`);

const importedTurnItemId = (threadId: ThreadId, index: number, full = false) =>
  TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${threadId}:${messageSlot(index, full)}`);

type HistoryMessage = Omit<AgentSessionScanner.AgentSessionThreadMessage, "role"> & {
  readonly role: AgentSessionScanner.AgentSessionThreadMessage["role"] | "reasoning";
};

function messageEvents(input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: HistoryMessage;
  readonly full?: boolean;
  readonly ordinal?: number;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const ordinal = input.ordinal ?? input.index + 1;
  const suffix = messageSlot(input.index, input.full);
  const messageId = importedMessageId(input.threadId, input.index, input.full);
  const turnItemId = importedTurnItemId(input.threadId, input.index, input.full);
  const at = dateTime(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(turnItemId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${IMPORT_EVENT_PREFIX}:message:${input.threadId}:${suffix}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}

const importedContextUsage = (thread: AgentSessionScanner.AgentSessionThread) =>
  thread.contextTokens === null ? null : { usedTokens: thread.contextTokens };

const providerThreadEvent = (
  threadId: ThreadId,
  payload: OrchestrationV2ProviderThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${payload.id}`),
  type: "provider-thread.updated",
  threadId,
  driver: payload.driver,
  providerInstanceId: payload.providerInstanceId,
  occurredAt: payload.updatedAt,
  payload,
});

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
}

const runHistoryBatches = Effect.fn("AgentSessionImporter.runHistoryBatches")(function* <A, E, E2>(
  history: Stream.Stream<A, E>,
  sizeOf: (entry: A) => number,
  consume: (messages: ReadonlyArray<A>, start: number) => Effect.Effect<void, E2>,
) {
  let messages: Array<A> = [];
  let start = 0;
  let bytes = 0;
  const flush = Effect.suspend(() => {
    if (messages.length === 0) return Effect.void;
    const batch = messages;
    const offset = start;
    start += messages.length;
    messages = [];
    bytes = 0;
    return consume(batch, offset);
  });
  yield* Stream.runForEach(history, (message) =>
    Effect.gen(function* () {
      const size = sizeOf(message);
      if (
        messages.length >= FULL_HISTORY_BATCH_MESSAGES ||
        bytes + size > FULL_HISTORY_BATCH_BYTES
      ) {
        yield* flush;
      }
      messages.push(message);
      bytes += size;
    }),
  );
  yield* flush;
});

const historyMessageSize = (message: AgentSessionScanner.AgentSessionThreadMessage) =>
  Buffer.byteLength(message.text);

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
  const persistFullHistory = Effect.fn("AgentSessionImporter.persistFullHistory")(function* (
    threadId: ThreadId,
    source: AgentSessionImportSource,
    history: AgentSessionScanner.AgentSessionFullHistory,
    existing: boolean,
    priorHistoryMessageCount?: number,
  ) {
    const legacySlotsByIndex = new Map<number, number>();
    let hasFullMessages = false;
    let historicLimit: number | undefined;
    let conflicted = false;
    let messageCountImported = 0;
    const noticeId = TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`);
    const notice = existing
      ? yield* orchestrator.getTurnItem({ threadId, itemId: noticeId })
      : null;
    if (existing) {
      const hasLocalRuns = (yield* orchestrator.getRunCount(threadId)) > 0;
      const messageCount = yield* orchestrator.getMessageCount(threadId, { runlessOnly: true });
      const ids = Array.from({ length: LEGACY_HISTORY_LIMIT }, (_, index) =>
        importedMessageId(threadId, index),
      );
      const legacy = yield* orchestrator.getMessagesById(threadId, ids);
      hasFullMessages = messageCount > legacy.size;
      if (messageCount > 0 || hasLocalRuns) {
        // Older imports only persisted the size of the gap in their timeline notice.
        const omitted =
          notice?.type === "system_notice"
            ? Number(
                /^(?:Restored |Imported the complete conversation, including )?(\d+) earlier messages?/.exec(
                  notice.message,
                )?.[1],
              )
            : 0;
        if (!Number.isSafeInteger(omitted)) return "conflict" as const;
        const tailStart = omitted + legacy.size - LEGACY_HISTORY_LIMIT;
        const oldTotal = legacy.size + omitted;
        if (hasLocalRuns) {
          // The provider may have recorded our local turns after the original import.
          historicLimit = priorHistoryMessageCount ?? oldTotal;
          if (historicLimit === 0 || historicLimit < oldTotal) return "conflict" as const;
        }
        const validate =
          historicLimit === undefined ? history : history.pipe(Stream.take(historicLimit + 1));
        let validatedThrough = 0;
        let firstUser: number | undefined;
        let matched = 0;
        let matches = true;
        yield* runHistoryBatches(validate, historyMessageSize, (messages, start) =>
          Effect.gen(function* () {
            const fullIds: Array<MessageId> = [];
            const fullMessages: Array<AgentSessionScanner.AgentSessionThreadMessage> = [];
            for (const [offset, message] of messages.entries()) {
              const index = start + offset;
              if (historicLimit !== undefined && index >= historicLimit) {
                conflicted = true;
                break;
              }
              validatedThrough = index + 1;
              if (message.role === "user") firstUser ??= index;
              let slot: number | undefined;
              if (omitted === 0 && index < legacy.size) {
                slot = index;
              } else if (omitted > 0 && index < oldTotal) {
                if (firstUser !== undefined && firstUser < tailStart) {
                  if (index === firstUser) slot = 0;
                  else if (index > tailStart) slot = index - tailStart;
                } else if (index >= tailStart) {
                  slot = index - tailStart;
                }
              }
              if (slot === undefined) {
                fullIds.push(importedMessageId(threadId, index, true));
                fullMessages.push(message);
                continue;
              }
              const stored = legacy.get(importedMessageId(threadId, slot));
              if (
                stored?.role !== message.role ||
                stored.text !== message.text ||
                stored.runId !== null
              ) {
                matches = false;
                return;
              }
              legacySlotsByIndex.set(index, slot);
              matched++;
            }
            if (!hasFullMessages) return;
            const stored = yield* orchestrator.getMessagesById(threadId, fullIds);
            for (const [offset, id] of fullIds.entries()) {
              const row = stored.get(id);
              if (row === undefined) continue;
              const message = fullMessages[offset];
              if (row.role !== message?.role || row.text !== message.text || row.runId !== null) {
                matches = false;
                return;
              }
              matched++;
            }
          }),
        );
        if (
          !matches ||
          matched !== messageCount ||
          legacySlotsByIndex.size !== legacy.size ||
          (historicLimit !== undefined && validatedThrough < historicLimit)
        ) {
          return "conflict" as const;
        }
      }
    }

    // Relocate the saved tail from the end first, preserving its item IDs and payloads.
    // The source position IDs make any already committed insertion safe to replay.
    const firstOrdinal = notice === null ? 1 : 2;
    const moves = Array.from(legacySlotsByIndex)
      .filter(([index, slot]) => index !== slot)
      .reverse();
    const items = yield* Effect.forEach(moves, ([index, slot]) =>
      orchestrator
        .getTurnItem({ threadId, itemId: importedTurnItemId(threadId, slot) })
        .pipe(Effect.map((item) => ({ index, item }))),
    );
    if (items.some(({ item }) => item === null || item.runId !== null)) return "conflict" as const;
    yield* runtimes.recordImportedTranscript({
      threadId,
      source: {
        ...source,
        history: "pending",
        ...(historicLimit === undefined ? {} : { historyMessageCount: historicLimit }),
      },
    });
    let updated = false;
    const movedItems = items.flatMap(({ index, item }) => {
      const ordinal = index + firstOrdinal;
      return item === null || item.ordinal === ordinal ? [] : [{ ...item, ordinal }];
    });
    yield* runHistoryBatches(
      Stream.fromIterable(movedItems),
      (item) =>
        "text" in item && typeof item.text === "string" ? Buffer.byteLength(item.text) : 0,
      (batch) =>
        eventSink
          .write({
            preserveImportedHistoryPositions: true,
            events: batch.map((item) => ({
              id: EventId.make(`${item.id}:full-ordinal:${item.ordinal}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: item.updatedAt,
              payload: item,
            })),
          })
          .pipe(
            Effect.tap((events) =>
              Effect.sync(() => {
                updated ||= events.length > 0;
              }),
            ),
            Effect.asVoid,
          ),
    );
    const historicalMessages =
      historicLimit === undefined ? history : history.pipe(Stream.take(historicLimit));
    yield* runHistoryBatches(historicalMessages, historyMessageSize, (messages, start) =>
      Effect.gen(function* () {
        messageCountImported = start + messages.length;
        const pending = messages.flatMap((message, offset) => {
          const index = start + offset;
          return legacySlotsByIndex.has(index) ? [] : [{ index, message }];
        });
        const persisted = hasFullMessages
          ? yield* orchestrator.getMessagesById(
              threadId,
              pending.map(({ index }) => importedMessageId(threadId, index, true)),
            )
          : undefined;
        const events = pending.flatMap(({ index, message }) =>
          persisted?.has(importedMessageId(threadId, index, true))
            ? []
            : messageEvents({
                threadId,
                index,
                message,
                full: true,
                ordinal: index + firstOrdinal,
              }),
        );
        if (events.length === 0) return;
        const committed = yield* eventSink.write({
          events,
          preserveImportedHistoryPositions: true,
        });
        updated ||= committed.length > 0;
      }),
    );
    const omitted = notice?.type === "system_notice" ? /^\d+/.exec(notice.message)?.[0] : undefined;
    if (notice?.type === "system_notice" && omitted !== undefined) {
      const committed = yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${noticeId}:completed`),
            type: "turn-item.updated",
            threadId,
            occurredAt: notice.updatedAt,
            payload: {
              ...notice,
              message: `Restored ${omitted} earlier ${omitted === "1" ? "message" : "messages"} from the original import.`,
            },
          },
        ],
      });
      updated ||= committed.length > 0;
    }
    yield* runtimes.recordImportedTranscript({
      threadId,
      source: {
        ...source,
        history: conflicted ? "historical" : "all",
        historyMessageCount: messageCountImported,
      },
    });
    if (conflicted) return updated ? ("backfilledWithConflict" as const) : ("conflict" as const);
    return updated ? true : null;
  });

  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    // Imports run in full access, except under a policy ceiling: then in the project's default,
    // which the policy keeps under it, so imported threads never sit above the ceiling.
    const runtimeMode =
      ceiling === undefined
        ? DEFAULT_RUNTIME_MODE
        : yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
            ),
            Effect.map((settings) => {
              const mode = resolveProjectSettings(settings, input.projectId, project).settings
                .defaultRuntimeMode;
              return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
            }),
          );
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    // A deleted thread's transcripts are not imported any more, so the scan reads them again.
    const importedRows = runtimeRows.flatMap((runtime) => {
      const sources = AgentSessionScanner.decodeImportedTranscriptPayload(
        runtime.runtimePayload,
      ).pipe(
        Option.flatMapNullishOr((payload) => payload.importedTranscripts),
        Option.getOrElse(() => []),
      );
      return sources.length === 0 ? [] : [{ threadId: runtime.threadId, sources }];
    });
    const completedSources: Array<(typeof importedRows)[number]["sources"][number]> = [];
    for (let offset = 0; offset < importedRows.length; offset += THREAD_METADATA_BATCH_SIZE) {
      const batch = importedRows.slice(offset, offset + THREAD_METADATA_BATCH_SIZE);
      const threads = yield* orchestrator
        .getThreadLinkMetadata(batch.map(({ threadId }) => threadId))
        .pipe(
          Effect.mapError(
            (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
          ),
        );
      for (const { threadId, sources } of batch) {
        if (threads[threadId]?.projectId === input.projectId) {
          for (const source of sources) completedSources.push(source);
        }
      }
    }
    const outcomes = scanner.recentThreads(
      project.workspaceRoot,
      completedSources,
      input.history ?? "recent",
    );
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let skippedCount = 0;
    let conflictedCount = 0;
    let remainingCount = 0;
    let truncated = false;
    const skipped = new Map<ImportSkipReason, number>();
    const skip = (reason: ImportSkipReason) => {
      skippedCount += 1;
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    };

    yield* Stream.runForEach(outcomes, (outcome) =>
      Effect.gen(function* () {
        if (outcome._tag === "DiscoveryTruncated") {
          truncated = true;
          return;
        }
        if (outcome._tag === "Deferred") {
          remainingCount += 1;
          return;
        }
        if (outcome._tag === "Skipped") {
          skip(outcome.reason);
          return;
        }
        const source = outcome.source;
        const threadId = ThreadId.make(
          `import:${source.providerInstanceId}:${source.providerSessionId}`,
        );
        if (outcome._tag === "AlreadyImported") {
          if (input.history === "all" && outcome.source.history === "historical") {
            conflictedCount += 1;
          }
          importedThreadIds.add(threadId);
          return;
        }
        if (outcome._tag === "Duplicate") {
          if (importedThreadIds.has(threadId)) {
            yield* threadCommands
              .withLock(
                threadId,
                Effect.gen(function* () {
                  const runtime = yield* runtimes.getByThreadId({ threadId });
                  const sources = Option.flatMap(runtime, (row) =>
                    AgentSessionScanner.decodeImportedTranscriptPayload(row.runtimePayload),
                  ).pipe(Option.getOrUndefined)?.importedTranscripts;
                  const full = input.history === "all" && source.provider !== "pi";
                  const completed = sources?.findLast(
                    (transcript) =>
                      transcript.providerInstanceId === source.providerInstanceId &&
                      transcript.providerSessionId === source.providerSessionId &&
                      (transcript.history === "all" || transcript.history === "historical"),
                  );
                  if (!full && sources?.some((transcript) => transcript.history !== undefined))
                    return;
                  if (full && completed?.history === undefined) return;
                  yield* runtimes.recordImportedTranscript({
                    threadId,
                    source:
                      completed?.history === undefined
                        ? source
                        : {
                            ...source,
                            history: completed.history,
                            ...(completed.historyMessageCount === undefined
                              ? {}
                              : {
                                  historyMessageCount: completed.historyMessageCount,
                                }),
                          },
                  });
                }),
              )
              .pipe(Effect.ignore);
          }
          return;
        }

        const imported = yield* threadCommands
          .withLock(
            threadId,
            Effect.gen(function* () {
              const thread = outcome.thread;
              if (
                thread.source === "claudeAgent" &&
                !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
              ) {
                return yield* new AgentSessionUnresumableSessionError({
                  source: thread.source,
                  providerSessionId: thread.providerSessionId,
                });
              }
              const driver = ProviderDriverKind.make(thread.source);
              // Pi resumes by session file path; its session UUID only names the thread.
              const nativeThreadId =
                thread.source === "pi" ? source.filePath : thread.providerSessionId;
              const persistRuntime = runtimes.upsert({
                threadId,
                providerName: driver,
                providerInstanceId: thread.providerInstanceId,
                adapterKey: driver,
                runtimeMode,
                status: "stopped",
                lastSeenAt: thread.updatedAt,
                resumeCursor:
                  thread.source === "claudeAgent"
                    ? { threadId, resume: thread.providerSessionId }
                    : { threadId: nativeThreadId },
                runtimePayload: { cwd: outcome.worktree?.path ?? project.workspaceRoot },
              });
              const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
              if (Option.isSome(existing)) {
                if (
                  existing.value.thread.deletedAt === null &&
                  existing.value.thread.projectId !== input.projectId
                ) {
                  return yield* new AgentSessionThreadProjectConflictError({
                    threadId,
                    expectedProjectId: input.projectId,
                    actualProjectId: existing.value.thread.projectId,
                  });
                }
                if (existing.value.thread.historyOrigin !== "v1_import") {
                  return yield* new AgentSessionThreadModifiedError({ threadId });
                }
              }
              if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
                // Import event ids name a message slot, and a slot's later revisions need their own.
                const writeRevision = Effect.fnUntraced(function* (
                  events: ReadonlyArray<OrchestrationV2DomainEvent>,
                ) {
                  if (events.length === 0) return;
                  yield* eventSink.write({
                    events: yield* Effect.forEach(events, (event) =>
                      Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                        ...event,
                        id,
                      })),
                    ),
                  });
                });
                const refreshContextUsage = Effect.gen(function* () {
                  const {
                    thread: { activeProviderThreadId },
                    runs,
                    providerThreads,
                  } = yield* orchestrator.getThreadRecords(threadId, ["runs", "providerThreads"]);
                  // Turns run here measure the context themselves.
                  if (runs.length > 0) return;
                  yield* writeRevision(
                    providerThreads
                      .filter(
                        (providerThread) =>
                          providerThread.id === activeProviderThreadId &&
                          (providerThread.contextUsage?.usedTokens ?? null) !==
                            thread.contextTokens,
                      )
                      .map((providerThread) =>
                        providerThreadEvent(threadId, {
                          ...providerThread,
                          contextUsage: importedContextUsage(thread),
                          updatedAt: dateTime(thread.updatedAt),
                        }),
                      ),
                  );
                });
                const runtime = yield* runtimes.getByThreadId({ threadId });
                const recorded = Option.flatMap(runtime, (row) =>
                  AgentSessionScanner.decodeImportedTranscriptPayload(row.runtimePayload),
                ).pipe(Option.getOrUndefined)?.importedTranscripts;
                if (outcome.fullMessages !== undefined) {
                  yield* persistRuntime;
                  yield* refreshContextUsage;
                  const previous = recorded?.findLast(
                    (transcript) =>
                      transcript.providerInstanceId === source.providerInstanceId &&
                      transcript.providerSessionId === source.providerSessionId &&
                      transcript.historyMessageCount !== undefined,
                  );
                  return yield* persistFullHistory(
                    threadId,
                    source,
                    outcome.fullMessages,
                    true,
                    previous?.historyMessageCount,
                  );
                }
                if (recorded?.some((transcript) => transcript.history !== undefined)) return false;
                // A transcript can change after the import. A thread without runs holds only
                // imported history, so it takes the changed messages; record the transcript
                // only once the thread holds exactly its messages.
                const reconcileStored = Effect.gen(function* () {
                  const { messages: stored, runs } = yield* orchestrator.getThreadRecords(
                    threadId,
                    ["messages", "runs"],
                  );
                  const changed = thread.messages.flatMap((message, index) =>
                    stored[index]?.role === message.role && stored[index]?.text === message.text
                      ? []
                      : messageEvents({ threadId, index, message }),
                  );
                  if (changed.length === 0 && stored.length === thread.messages.length) return true;
                  if (runs.length > 0) {
                    // Turns run here shift positions against a capped transcript window, so match
                    // by content: only a transcript message the thread lacks counts as skipped.
                    const unmatched = new Map<string, number>();
                    for (const { role, text } of stored) {
                      const key = `${role}:${text}`;
                      unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
                    }
                    const holdsAll = thread.messages.every(({ role, text }) => {
                      const key = `${role}:${text}`;
                      const left = unmatched.get(key) ?? 0;
                      unmatched.set(key, left - 1);
                      return left > 0;
                    });
                    return holdsAll ? null : false;
                  }
                  if (stored.length > thread.messages.length) return false;
                  yield* writeRevision([
                    ...(thread.omittedMessageCount > 0
                      ? [
                          historyTruncatedEvent({
                            threadId,
                            at: existing.value.thread.createdAt,
                            omittedMessageCount: thread.omittedMessageCount,
                          }),
                        ]
                      : []),
                    ...changed,
                  ]);
                  return true;
                });
                const current = yield* reconcileStored;
                if (current !== true) return current;
                yield* refreshContextUsage;
                yield* persistRuntime;
                yield* runtimes.recordImportedTranscript({ threadId, source });
                importedThreadIds.add(threadId);
                return null;
              }

              const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
              const providerThreadId = idAllocator.derive.providerThread({
                driver,
                providerInstanceId: thread.providerInstanceId,
                nativeThreadId,
              });
              const createdAt = dateTime(thread.createdAt);
              const updatedAt = dateTime(thread.updatedAt);
              const appThread: OrchestrationV2AppThread = {
                createdBy: "system",
                creationSource: "server",
                id: threadId,
                projectId: input.projectId,
                title: thread.title.trim() === "" ? "Untitled thread" : thread.title,
                providerInstanceId: thread.providerInstanceId,
                modelSelection: { instanceId: thread.providerInstanceId, model },
                runtimeMode,
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                branch: outcome.worktree?.branch ?? null,
                worktreePath: outcome.worktree?.path ?? null,
                linkedPullRequest: null,
                branchPullRequest: null,
                activeProviderThreadId: providerThreadId,
                historyOrigin: "v1_import",
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt,
                updatedAt,
                archivedAt: null,
                settledOverride: "settled",
                settledAt: updatedAt,
                unsettledAt: null,
                snoozedUntil: null,
                snoozedAt: null,
                pinnedAt: null,
                pinOrderKey: null,
                activeOrderKey: null,
                lastVisitedAt: null,
                deletedAt: null,
              };
              const providerThread: OrchestrationV2ProviderThread = {
                id: providerThreadId,
                driver,
                providerInstanceId: thread.providerInstanceId,
                providerSessionId: null,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                contextUsage: importedContextUsage(thread),
                pendingBackgroundTasks: [],
                createdAt,
                updatedAt,
              };

              const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
                {
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: thread.providerInstanceId,
                  occurredAt: createdAt,
                  payload: appThread,
                },
                ...(thread.omittedMessageCount > 0
                  ? [
                      historyTruncatedEvent({
                        threadId,
                        at: createdAt,
                        omittedMessageCount: thread.omittedMessageCount,
                      }),
                    ]
                  : []),
                ...thread.messages.flatMap((message, index) =>
                  messageEvents({ threadId, index, message }),
                ),
                providerThreadEvent(threadId, providerThread),
              ];
              // A deleted thread comes back as its transcript alone. Finish its purge, then create
              // it again in the tombstone: clients reload a thread whose replay holds a creation.
              const commit = Option.isNone(existing)
                ? eventSink.write({ unlessNativeThreadOwned: providerThread, events })
                : Effect.gen(function* () {
                    yield* maintenance.purgeDeletedThread(threadId);
                    // The purge leaves a thread that a live fork still shows or that queued teardown
                    // still reads; its title marks one that ran. That teardown works by thread id,
                    // so it must not find the thread restored.
                    const kept = yield* orchestrator.getThreadRecords(threadId, []);
                    if (
                      kept.thread.deletedAt === null ||
                      kept.thread.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
                    ) {
                      return null;
                    }
                    // The tombstone keeps the first import's creation event, and its id with it.
                    return yield* eventSink.write({
                      unlessNativeThreadOwned: providerThread,
                      events: yield* Effect.forEach(events, (event) =>
                        Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                          ...event,
                          id,
                        })),
                      ),
                    });
                  });
              const committed = yield* commit;
              if (committed === null) return "thread-deleting" as const;
              if (committed.length === 0) return null;
              yield* persistRuntime;
              if (outcome.fullMessages !== undefined) {
                return yield* persistFullHistory(threadId, source, outcome.fullMessages, false);
              }
              yield* runtimes.recordImportedTranscript({ threadId, source });
              return true;
            }),
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not import an agent session", {
                provider: outcome.thread.source,
                sessionId: outcome.thread.providerSessionId,
                cause,
              }).pipe(Effect.as("failed" as const)),
            ),
          );
        if (imported === "conflict" || imported === "backfilledWithConflict") {
          conflictedCount += 1;
        }
        if (imported === true || imported === "backfilledWithConflict") {
          importedThreadIds.add(threadId);
          importedCount += 1;
        } else if (imported === "conflict") {
          outcome.releaseFullHistorySlot?.();
        } else if (imported === false || imported === "failed" || imported === "thread-deleting") {
          outcome.releaseFullHistorySlot?.();
          skip(imported === false ? "thread-diverged" : imported);
        }
      }),
    );
    if (skippedCount > 0) {
      yield* Effect.logWarning("Skipped agent sessions during import", {
        projectId: input.projectId,
        skipped: Object.fromEntries(skipped),
      });
    }

    return {
      importedCount,
      skippedCount,
      ...(conflictedCount === 0 ? {} : { conflictedCount }),
      remainingCount,
      truncated,
    } satisfies AgentSessionImportResult;
  });

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        records.thread.deletedAt === null &&
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        requireExistingSession: true,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (session) {
            // session/resume replays nothing, so its empty snapshot is not an empty conversation.
            if (!session.providerSession.capabilities.threads.canReadThreadSnapshot) {
              return yield* new NativeHistoryUnsupportedError({ threadId: input.threadId });
            }
            return yield* session.readThreadSnapshot({ providerThread });
          }),
        ),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return { importRecentAgentThreads, importNativeHistory };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);
