import * as FileSystem from "effect/FileSystem";
import {
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  type ChatAttachment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isSvgAttachment } from "@t3tools/shared/image";

import { attachmentStoragePaths, extractedTextPath } from "../attachmentPaths.ts";
import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";

export class AttachmentClaimError extends Schema.TaggedError<AttachmentClaimError>()(
  "AttachmentClaimError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * A copy of another thread's file could not be made, as when its source is gone. Kept apart from a
 * claim failure so a caller can answer it as the refusal it gives for a file it cannot read.
 */
export class AttachmentStageError extends Schema.TaggedError<AttachmentStageError>()(
  "AttachmentStageError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const validateAttachmentLimits = Effect.fn("AttachmentClaims.validateAttachmentLimits")(
  function* (attachments: ReadonlyArray<ChatAttachment>) {
    const error = getProviderAttachmentLimitError(attachments);
    if (error) return yield* new AttachmentClaimError({ message: error });
  },
);

export interface ClaimedAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly claimedPaths: ReadonlyArray<string>;
}

export function attachmentIsPendingUpload(attachment: Pick<ChatAttachment, "id">): boolean {
  return parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT;
}

/** Remove partial claims only before dispatch, or after proving they were not accepted. */
export const releaseClaimedAttachments = Effect.fn("AttachmentClaims.releaseClaimedAttachments")(
  function* (claimedPaths: ReadonlyArray<string>) {
    if (claimedPaths.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(
      claimedPaths.flatMap(attachmentStoragePaths),
      (path) => fileSystem.remove(path, { force: true }).pipe(Effect.ignore),
      {
        concurrency: 1,
        discard: true,
      },
    ).pipe(Effect.uninterruptible);
  },
);

/** Where a pending upload would land in `threadId`, once its stored file is known to match. */
const planPendingClaim = Effect.fn("AttachmentClaims.planPendingClaim")(function* (
  threadId: string,
  attachment: ChatAttachment,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const claim = planAttachmentClaim({ attachmentsDir, threadId, attachmentId: attachment.id });
  if (!claim.ok) {
    return yield* new AttachmentClaimError({
      message: `Attachment '${attachment.name}' cannot be sent: ${claim.reason}.`,
    });
  }
  const info = yield* fileSystem.stat(claim.currentPath).pipe(
    Effect.mapError(
      (cause) =>
        new AttachmentClaimError({
          message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
          cause,
        }),
    ),
  );
  if (Number(info.size) !== attachment.sizeBytes) {
    return yield* new AttachmentClaimError({
      message: `Attachment '${attachment.name}' cannot be sent: stored size does not match.`,
    });
  }
  const normalized: ChatAttachment = {
    ...attachment,
    id: ChatAttachmentId.make(claim.finalId),
    name:
      attachment.type === "file" && isSvgAttachment(attachment) && !/\.svg$/i.test(attachment.name)
        ? `${attachment.name}.svg`
        : attachment.name,
    mimeType: attachment.mimeType.toLowerCase(),
  };
  if (resolveAttachmentPath({ attachmentsDir, attachment: normalized }) !== claim.finalPath) {
    return yield* new AttachmentClaimError({
      message: `Attachment '${attachment.name}' cannot be sent: attachment type does not match the upload.`,
    });
  }
  return { currentPath: claim.currentPath, finalPath: claim.finalPath, normalized };
});

/** Copies preserve the pending retry source after failed bootstrap; the pending sweep reclaims it. */
export const claimPendingAttachments = Effect.fn("AttachmentClaims.claimPendingAttachments")(
  function* (input: {
    readonly threadId: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  }) {
    yield* validateAttachmentLimits(input.attachments);
    if (
      new Set(input.attachments.map((attachment) => attachment.id)).size !==
      input.attachments.length
    ) {
      return yield* new AttachmentClaimError({
        message: "Duplicate attachment ids are not allowed.",
      });
    }
    if (!input.attachments.some(attachmentIsPendingUpload)) {
      return { attachments: input.attachments, claimedPaths: [] } satisfies ClaimedAttachments;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const claimedPaths: string[] = [];
    const documents = yield* DocumentText.DocumentText;
    const attachments = yield* Effect.forEach(
      input.attachments,
      (attachment) =>
        Effect.gen(function* () {
          if (!attachmentIsPendingUpload(attachment)) {
            return attachment;
          }
          const claim = yield* planPendingClaim(input.threadId, attachment);
          // Copies isolate edits from the retry source. Keep the uncancellable copy and rollback registration
          // uninterruptible so cleanup always sees completed writes.
          yield* fileSystem.copyFile(claim.currentPath, claim.finalPath).pipe(
            Effect.mapError(
              (cause) =>
                new AttachmentClaimError({
                  message: `Failed to claim attachment '${attachment.name}' for this thread.`,
                  cause,
                }),
            ),
            Effect.andThen(Effect.sync(() => claimedPaths.push(claim.finalPath))),
            Effect.uninterruptible,
          );
          const sidecar = extractedTextPath(claim.currentPath);
          if (yield* fileSystem.exists(sidecar).pipe(Effect.orElseSucceed(() => false))) {
            const finalSidecar = extractedTextPath(claim.finalPath);
            yield* fileSystem.copyFile(sidecar, finalSidecar).pipe(
              Effect.andThen(Effect.sync(() => claimedPaths.push(finalSidecar))),
              Effect.onError(() =>
                fileSystem.remove(finalSidecar, { force: true }).pipe(Effect.ignore),
              ),
              Effect.uninterruptible,
              Effect.ignore,
            );
          } else {
            const extracted = yield* documents.ensure(claim.finalPath);
            if (extracted) claimedPaths.push(extracted);
          }
          return claim.normalized;
        }),
      { concurrency: 1 },
    ).pipe(Effect.onError(() => releaseClaimedAttachments(claimedPaths)));
    return { attachments, claimedPaths } satisfies ClaimedAttachments;
  },
);

/** The stored file a copy would read, once it is known to match its record. */
const copySource = Effect.fn("AttachmentClaims.copySource")(function* (attachment: ChatAttachment) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const sourcePath = resolveAttachmentPath({ attachmentsDir, attachment });
  if (sourcePath === null) return yield* sourceUnavailable(attachment);
  const info = yield* fileSystem
    .stat(sourcePath)
    .pipe(Effect.mapError((cause) => sourceUnavailable(attachment, cause)));
  if (Number(info.size) !== attachment.sizeBytes) {
    return yield* new AttachmentStageError({
      message: `Attachment '${attachment.name}' cannot be sent: stored size does not match.`,
    });
  }
  return sourcePath;
});

const sourceUnavailable = (attachment: ChatAttachment, cause?: unknown) =>
  new AttachmentStageError({
    message: `Attachment '${attachment.name}' is no longer available in its thread.`,
    cause,
  });

/**
 * Stages another thread's file as a pending upload, so a send claims a copy of its own. Thread
 * deletion and queued-edit cleanup remove every file id a thread's messages hold, so two threads
 * must never share one. The send scope owns the staged upload.
 */
export const stageAttachmentCopy = Effect.fn("AttachmentClaims.stageAttachmentCopy")(function* (
  attachment: ChatAttachment,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const staged: ChatAttachment = {
    ...attachment,
    id: ChatAttachmentId.make(
      createPendingAttachmentId(
        attachment.type === "file" ? attachmentFileExtension(attachment.name) : undefined,
      ),
    ),
  };
  const stagedPath = resolveAttachmentPath({ attachmentsDir, attachment: staged });
  if (stagedPath === null) return yield* sourceUnavailable(attachment);
  const sourcePath = yield* copySource(attachment);
  yield* Effect.addFinalizer(() => releaseClaimedAttachments([stagedPath]));
  // Use a fresh mtime so a sweep cannot mistake an older source for an expired pending upload.
  yield* fileSystem.copyFile(sourcePath, stagedPath).pipe(
    Effect.mapError((cause) => sourceUnavailable(attachment, cause)),
    Effect.uninterruptible,
  );
  if (yield* fileSystem.exists(`${sourcePath}.txt`).pipe(Effect.orElseSucceed(() => false))) {
    yield* fileSystem
      .copyFile(`${sourcePath}.txt`, `${stagedPath}.txt`)
      .pipe(Effect.ignore, Effect.uninterruptible);
  }
  return staged;
});

/**
 * Stages the files other threads store, so a message can name its sources and still own a copy of
 * each. The thread's own files and real pending uploads pass through. The scope owns the copies.
 */
export const stageAttachmentCopies = Effect.fn("AttachmentClaims.stageAttachmentCopies")(function* (
  threadId: string,
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const ownSegment = toSafeThreadAttachmentSegment(threadId);
  return yield* Effect.forEach(
    attachments,
    (attachment) =>
      attachmentIsPendingUpload(attachment) ||
      parseThreadSegmentFromAttachmentId(attachment.id) === ownSegment
        ? Effect.succeed(attachment)
        : stageAttachmentCopy(attachment),
    { concurrency: 1 },
  );
});

/**
 * Refuses now what a launch's copies and claims would refuse when it starts, without copying. Two
 * references to one stored file are fine, since each gets its own copy; a pending upload keeps its
 * id, so it can be named once.
 */
export const checkLaunchAttachments = Effect.fn("AttachmentClaims.checkLaunchAttachments")(
  function* (threadId: string, attachments: ReadonlyArray<ChatAttachment>) {
    yield* validateAttachmentLimits(attachments);
    const uploads = attachments.filter(attachmentIsPendingUpload);
    if (new Set(uploads.map((upload) => upload.id)).size !== uploads.length) {
      return yield* new AttachmentClaimError({
        message: "Duplicate attachment ids are not allowed.",
      });
    }
    yield* Effect.forEach(
      attachments,
      (
        attachment,
      ): Effect.Effect<
        unknown,
        AttachmentClaimError | AttachmentStageError,
        ServerConfig.ServerConfig | FileSystem.FileSystem
      > =>
        attachmentIsPendingUpload(attachment)
          ? planPendingClaim(threadId, attachment)
          : copySource(attachment),
      { concurrency: 1, discard: true },
    );
  },
);
