import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Hex from "effect/encoding/Hex";
import type * as Tool from "effect/ai/Tool";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as PendingUploadOwners from "../../../assets/PendingUploadOwners.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Upload from "../../../assets/AttachmentUpload.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { accessValues, OneTimeAccess } from "../../oneTimeAccess.ts";
import {
  isThreadManagementError,
  stableCommandId,
  threadManagementFailure,
} from "../../OrchestratorMcpService.ts";
import {
  assertSendableThread,
  type Caller,
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { decodeMcpUpload, type McpAttachmentInput } from "./input.ts";
import { AttachmentToolkit } from "./tools.ts";

const attachmentSendIds = Effect.fn("mcp.attachmentSendIds")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadId: string,
  input: Tool.Parameters<typeof AttachmentToolkit.tools.t3_thread_send_attachments>,
) {
  if (input.clientRequestId === undefined) {
    const commandId = yield* newCommandId();
    return { commandId, messageId: MessageId.make(commandId) };
  }
  const commandId = stableCommandId({
    scope,
    requestKey: input.clientRequestId,
    operation: "thread-send-attachments",
  });
  // A key identifies one command. Hash the request into its message id before claims replace the upload ids.
  const crypto = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(
    stableStringify([commandId, threadId, input.message ?? "", input.attachments]),
  );
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return { commandId, messageId: MessageId.make(`message:mcp:attachments:${Hex.encode(digest)}`) };
});

const uploadNeedsMetadata = (id: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `Attachment '${id}' is a pending upload: pass a valid type, name, mimeType and sizeBytes.`,
  });

const sourceNotFound = (source: ThreadId, id: string) =>
  new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: `Thread ${source} was not found here, so attachment '${id}' cannot be copied from it. Attachments are copied only between threads in one environment; prepare the upload through the destination environment's MCP connection, then POST the file there.`,
  });

const notStored = (id: string, source: ThreadId | undefined) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      source === undefined
        ? `Attachment '${id}' is not a pending upload or a file in the target thread or yours. Pass sourceThreadId for another thread here, or prepare and POST the upload through the destination environment's MCP connection.`
        : `Attachment '${id}' is not in thread ${source}. t3_thread_read lists each message's attachments.`,
  });

/** What a person is shown of a call's files, and the bytes each holds as they are asked. */
const describeAttachments = Effect.fn("mcp.describeAttachments")(function* (
  input: Parameters<typeof resolveRequestedSources>[0],
) {
  const files = (yield* resolveRequestedSources(input)).map(({ attachment }) => attachment);
  return {
    values: files.map(({ id, name, mimeType, sizeBytes }) => ({
      field: "attachment",
      name,
      value: `${mimeType}, ${sizeBytes} bytes, ${id}`,
    })),
    digests: yield* Effect.forEach(
      files,
      Effect.fnUntraced(function* (file) {
        const digest = yield* Claims.attachmentDigest(file).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
        if (digest !== undefined) return digest;
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Attachment '${file.name}' has not been uploaded. POST its bytes first.`,
        });
      }),
    ),
  };
});

/**
 * The record each requested id names, and the thread that holds it. A pending upload passes
 * through. Any other id names a file a thread's messages already hold: in `sourceThreadId`, else
 * the target, else the calling thread.
 */
const resolveRequestedSources = Effect.fn("mcp.resolveRequestedSources")(function* (input: {
  readonly requested: ReadonlyArray<McpAttachmentInput>;
  /** Undefined for a thread being launched. */
  readonly targetThreadId: ThreadId | undefined;
  readonly callerThreadId: ThreadId | undefined;
  readonly threads: Caller["threads"];
}) {
  const storedIds = input.requested.flatMap((requested) =>
    Claims.attachmentIsPendingUpload(requested) ? [] : [requested.id],
  );
  const storedByThread = new Map<ThreadId, ReadonlyMap<string, ChatAttachment> | null>();
  // Readable as t3_thread_read reads: the target and caller are checked already, others must be live.
  const storedIn = Effect.fn("mcp.storedAttachmentsIn")(function* (threadId: ThreadId) {
    const cached = storedByThread.get(threadId);
    if (cached !== undefined) return cached;
    const shell = yield* input.threads.getThreadShell(threadId);
    const records =
      shell === null || shell.deletedAt !== null
        ? null
        : yield* input.threads.getThreadRecords(threadId, ["messages"], {
            messageAttachmentIds: storedIds,
          });
    const stored =
      records === null || records.thread.deletedAt !== null
        ? null
        : new Map(
            records.messages.flatMap((message) =>
              message.attachments.map((attachment) => [attachment.id, attachment] as const),
            ),
          );
    storedByThread.set(threadId, stored);
    return stored;
  }, Effect.mapError(unavailable));
  return yield* Effect.forEach(
    input.requested,
    Effect.fnUntraced(function* (requested) {
      if (Claims.attachmentIsPendingUpload(requested)) {
        const upload = decodeMcpUpload(requested);
        if (Option.isNone(upload)) return yield* uploadNeedsMetadata(requested.id);
        return { attachment: upload.value, source: undefined };
      }
      const sources =
        requested.sourceThreadId === undefined
          ? [input.targetThreadId, input.callerThreadId].filter((id) => id !== undefined)
          : [requested.sourceThreadId];
      for (const source of sources) {
        const stored = yield* storedIn(source);
        if (stored === null) return yield* sourceNotFound(source, requested.id);
        const attachment = stored.get(requested.id);
        if (attachment === undefined) continue;
        if (attachment.type === "file" && attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Attachment '${attachment.name}' exceeds the 50 MiB agent file limit.`,
          });
        return { attachment, source };
      }
      return yield* notStored(requested.id, requested.sourceThreadId);
    }),
    { concurrency: 1 },
  );
});

/**
 * The attachments a send carries. Another thread's file is staged as a pending copy for the send
 * to claim and is released with the enclosing scope. `copyAll` does so for the target's own files
 * too: a send a person approved checks its own copy, which a message's stored file never gets.
 */
export const resolveRequestedAttachments = Effect.fn("mcp.resolveRequestedAttachments")(
  function* (input: {
    readonly requested: ReadonlyArray<McpAttachmentInput>;
    readonly targetThreadId: ThreadId;
    readonly callerThreadId: ThreadId | undefined;
    readonly threads: Caller["threads"];
    readonly copyAll?: boolean;
  }) {
    return yield* Effect.forEach(
      yield* resolveRequestedSources(input),
      ({ attachment, source }) =>
        source === undefined || (source === input.targetThreadId && input.copyAll !== true)
          ? Effect.succeed(attachment)
          : Claims.stageAttachmentCopy(attachment).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
              ),
            ),
      { concurrency: 1 },
    );
  },
);

/**
 * The attachments a launch carries: the records themselves, checked but not copied. The launch can
 * wait in a queue, so it makes its copies when it starts.
 */
export const resolveLaunchAttachments = Effect.fn("mcp.resolveLaunchAttachments")(
  function* (input: {
    readonly requested: ReadonlyArray<McpAttachmentInput>;
    readonly threadId: ThreadId;
    readonly callerThreadId: ThreadId | undefined;
    readonly threads: Caller["threads"];
  }) {
    const resolved = yield* resolveRequestedSources({ ...input, targetThreadId: undefined });
    const attachments = resolved.map(({ attachment }) => attachment);
    yield* Claims.checkLaunchAttachments(input.threadId, attachments).pipe(
      Effect.mapError(launchAttachmentFailure),
    );
    return {
      attachments,
      sourceThreadIds: [
        ...new Set(resolved.flatMap(({ source }) => (source === undefined ? [] : [source]))),
      ],
    };
  },
);

export const launchAttachmentFailure = (error: Claims.AttachmentClaimError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "source" ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

export const layer = McpToolAccess.toLayer(
  AttachmentToolkit,
  Effect.gen(function* () {
    const sendToThread = yield* ThreadMessageIntake.makeAttachmentSender;
    const assetSigner = yield* AssetSigner.AssetSigner;
    const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
    return {
      // A pending upload belongs to its caller until a send claims it, so
      // linked callers may stage the uploads their own sends need.
      t3_attachment_prepare_upload: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const result = yield* Upload.issueAttachmentUploadUrl(input.upload).pipe(
              Effect.provideService(AssetSigner.AssetSigner, assetSigner),
              Effect.mapError(unavailable),
            );
            const scope = yield* McpInvocationContext.McpInvocationContext;
            yield* uploadOwners.record(
              result.attachmentId,
              McpInvocationContext.pendingUploadOwner(scope),
            );
            const { origin } = scope;
            return origin === undefined
              ? result
              : { ...result, uploadUrl: `${origin}${result.relativeUrl}` };
          }),
        { linkedCallers: "allowed" },
      ),
      t3_attachment_discard: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            if (
              !uploadOwners.owns(input.attachmentId, McpInvocationContext.pendingUploadOwner(scope))
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Only the caller that prepared a pending upload can discard it.",
              });
            }
            yield* Upload.deletePendingAttachment(input.attachmentId);
            yield* uploadOwners.forget(input.attachmentId);
            return {};
          }),
        { linkedCallers: "allowed" },
      ),
      t3_thread_send_attachments: McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const { caller, threads, projection, scope } = yield* readThread(input.threadId);
            yield* assertSendableThread(projection.thread, caller?.id);
            if (projection.thread.archivedAt !== null)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Unarchive the target thread before sending attachments.",
              });
            const access = yield* OneTimeAccess;
            const digests = access !== undefined && "limits" in access ? access.files : undefined;
            const attachments = yield* resolveRequestedAttachments({
              requested: input.attachments,
              targetThreadId: projection.thread.id,
              callerThreadId: caller?.id,
              threads,
              copyAll: digests !== undefined,
            });
            const { commandId, messageId } = yield* attachmentSendIds(
              scope,
              projection.thread.id,
              input,
            );
            const result = yield* sendToThread({
              retryable: input.clientRequestId !== undefined,
              projectId: projection.thread.projectId,
              threadId: projection.thread.id,
              commandId,
              messageId,
              ...(caller === undefined ? {} : { senderThreadId: caller.id }),
              // A linked environment's agent has no thread here; the link names it.
              ...(caller === undefined && scope.client?.senderThread !== undefined
                ? { linkedSender: scope.client.senderThread }
                : {}),
              text: input.message ?? "",
              attachments,
              digests,
              mode: "auto",
              createdBy: "agent",
              creationSource: "mcp",
            }).pipe(
              Effect.mapError((error) => {
                switch (error._tag) {
                  case "AttachmentSendConflictError":
                    return new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: error.message,
                    });
                  case "AttachmentClaimError":
                    return new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    });
                  default:
                    return isThreadManagementError(error)
                      ? threadManagementFailure(error)
                      : dispatchFailure(error);
                }
              }),
            );
            return {
              threadId: projection.thread.id,
              messageId,
              runId: result.run.id,
              status: result.run.status,
            };
          }).pipe(Effect.scoped),
        {
          action: "thread-send",
          describe: Effect.fn("mcp.sendRequest")(function* (input, target) {
            const { scope, threads } = yield* readCaller();
            const files = yield* describeAttachments({
              requested: input.attachments,
              targetThreadId: target.id,
              callerThreadId: scope.thread?.threadId,
              threads,
            });
            return {
              values: [
                ...accessValues(input, ["threadId", "attachments", "clientRequestId"]),
                ...files.values,
              ],
              files: files.digests,
            };
          }),
        },
      ),
    };
  }),
);
