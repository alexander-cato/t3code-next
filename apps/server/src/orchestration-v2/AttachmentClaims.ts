import * as FileSystem from "effect/FileSystem";
import {
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { isSvgAttachment } from "@t3tools/shared/image";

import { attachmentStoragePaths, extractedTextPath } from "../attachmentPaths.ts";
import {
  attachmentFileExtension,
  createAttachmentId,
  createDeterministicAttachmentId,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { fileDigest, reserveDiskSpace } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";

export class AttachmentClaimError extends Schema.TaggedError<AttachmentClaimError>()(
  "AttachmentClaimError",
  {
    message: Schema.String,
    /** A thread's file that cannot be read as stored, or a disk without room for a copy. */
    reason: Schema.optional(Schema.Literals(["source", "disk"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** Files copied from other threads for one launch, each copy counted: ten of the largest. */
const LAUNCH_COPY_MAX_BYTES = 10 * PROVIDER_SEND_TURN_MAX_FILE_BYTES;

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

interface PlannedCopy {
  readonly currentPath: string;
  readonly finalPath: string;
  readonly attachment: ChatAttachment;
  /** What the copy must hold, when a person approved these exact bytes. */
  readonly digest?: string | undefined;
}

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

/** The size of a stored file, or undefined for a link: following one would read another file. */
const storedSize = Effect.fn("AttachmentClaims.storedSize")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const isLink = yield* fileSystem.readLink(path).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  const info = yield* fileSystem.stat(path);
  return isLink || info.type !== "File" ? undefined : Number(info.size);
});

/** Uploads keep an SVG's type in its name, which the stored file's extension comes from. */
const storedName = (attachment: ChatAttachment) =>
  attachment.type === "file" && isSvgAttachment(attachment) && !/\.svg$/i.test(attachment.name)
    ? `${attachment.name}.svg`
    : attachment.name;

/** Where a pending upload would land in `threadId`, once its stored file is known to match. */
const planPendingClaim = Effect.fn("AttachmentClaims.planPendingClaim")(function* (
  threadId: string,
  attachment: ChatAttachment,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const refuse = (reason: string, cause?: unknown) =>
    new AttachmentClaimError({
      message: `Attachment '${attachment.name}' cannot be sent: ${reason}.`,
      cause,
    });
  const claim = planAttachmentClaim({ attachmentsDir, threadId, attachmentId: attachment.id });
  if (!claim.ok) return yield* refuse(claim.reason);
  const size = yield* storedSize(claim.currentPath).pipe(
    Effect.mapError((cause) => refuse("attachment not found", cause)),
  );
  if (size !== attachment.sizeBytes) return yield* refuse("stored size does not match");
  const normalized: ChatAttachment = {
    ...attachment,
    id: ChatAttachmentId.make(claim.finalId),
    name: storedName(attachment),
    mimeType: attachment.mimeType.toLowerCase(),
  };
  if (resolveAttachmentPath({ attachmentsDir, attachment: normalized }) !== claim.finalPath) {
    return yield* refuse("attachment type does not match the upload");
  }
  return {
    currentPath: claim.currentPath,
    finalPath: claim.finalPath,
    attachment: normalized,
  } satisfies PlannedCopy;
});

/** Another thread's stored file, once it is known to match its record. */
const storedSource = Effect.fn("AttachmentClaims.storedSource")(function* (
  attachment: ChatAttachment,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  if (path === null) return yield* copyFailed(attachment);
  const size = yield* storedSize(path).pipe(
    Effect.mapError((cause) => copyFailed(attachment, cause)),
  );
  if (size !== attachment.sizeBytes) return yield* storedFileChanged(attachment);
  return path;
});

/** The bytes an attachment holds now, or undefined for an upload whose bytes were never posted. */
export const attachmentDigest = Effect.fn("AttachmentClaims.attachmentDigest")(function* (
  attachment: ChatAttachment,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const path = attachmentIsPendingUpload(attachment)
    ? resolveAttachmentPathById({ attachmentsDir, attachmentId: attachment.id })
    : yield* storedSource(attachment);
  if (path === null) return undefined;
  return yield* fileDigest(path).pipe(Effect.mapError((cause) => copyFailed(attachment, cause)));
});

const storedFileChanged = (attachment: ChatAttachment) =>
  new AttachmentClaimError({
    message: `Attachment '${attachment.name}' cannot be sent: the stored file changed.`,
    reason: "source",
  });

const isDiskFull = (error: PlatformError.PlatformError) => {
  const { cause } = error.reason;
  return (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ENOSPC" || cause.code === "EDQUOT")
  );
};

const diskFull = (cause?: unknown) =>
  new AttachmentClaimError({
    message: "There is not enough free disk space to copy the attachments.",
    reason: "disk",
    cause,
  });

const copyFailed = (attachment: ChatAttachment, cause?: PlatformError.PlatformError) =>
  cause !== undefined && isDiskFull(cause)
    ? diskFull(cause)
    : new AttachmentClaimError({
        message:
          cause === undefined || isNotFound(cause)
            ? `Attachment '${attachment.name}' is no longer available in its thread.`
            : `Attachment '${attachment.name}' could not be read or copied on this machine.`,
        reason: "source",
        cause,
      });

/** Copies planned files into a thread, with their extracted text. A failure removes them all. */
const copyPlanned = Effect.fn("AttachmentClaims.copyPlanned")(function* (
  planned: ReadonlyArray<PlannedCopy | ChatAttachment>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const documents = yield* DocumentText.DocumentText;
  const claimedPaths: string[] = [];
  const attachments = yield* Effect.forEach(
    planned,
    (claim) =>
      Effect.gen(function* () {
        if (!("finalPath" in claim)) return claim;
        // Copies isolate edits from the retry source. Keep the uncancellable copy and rollback registration
        // uninterruptible so cleanup always sees completed writes.
        yield* Effect.sync(() => claimedPaths.push(claim.finalPath)).pipe(
          Effect.andThen(fileSystem.copyFile(claim.currentPath, claim.finalPath)),
          Effect.mapError((cause) =>
            isDiskFull(cause)
              ? diskFull(cause)
              : new AttachmentClaimError({
                  message: `Failed to claim attachment '${claim.attachment.name}' for this thread.`,
                  cause,
                }),
          ),
          Effect.uninterruptible,
        );
        // Checked on the copy: its source can still change after any check of its own.
        if (
          claim.digest !== undefined &&
          claim.digest !==
            (yield* fileDigest(claim.finalPath).pipe(Effect.orElseSucceed(() => undefined)))
        ) {
          return yield* storedFileChanged(claim.attachment);
        }
        const sidecar = extractedTextPath(claim.currentPath);
        // Nobody approved the source's extracted text, so an approved copy extracts its own.
        if (
          claim.digest === undefined &&
          (yield* fileSystem.exists(sidecar).pipe(Effect.orElseSucceed(() => false)))
        ) {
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
        return claim.attachment;
      }),
    { concurrency: 1 },
  ).pipe(Effect.onError(() => releaseClaimedAttachments(claimedPaths)));
  return { attachments, claimedPaths } satisfies ClaimedAttachments;
});

const duplicateIds = () =>
  new AttachmentClaimError({ message: "Duplicate attachment ids are not allowed." });

const hasDuplicates = (attachments: ReadonlyArray<ChatAttachment>) =>
  new Set(attachments.map((attachment) => attachment.id)).size !== attachments.length;

/** Copies preserve the pending retry source after failed bootstrap; the pending sweep reclaims it. */
export const claimPendingAttachments = Effect.fn("AttachmentClaims.claimPendingAttachments")(
  function* (input: {
    readonly threadId: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    /** By position, the bytes a person approved. Every attachment is then a pending upload. */
    readonly digests?: ReadonlyArray<string> | undefined;
  }) {
    yield* validateAttachmentLimits(input.attachments);
    if (hasDuplicates(input.attachments)) return yield* duplicateIds();
    if (!input.attachments.some(attachmentIsPendingUpload)) {
      return { attachments: input.attachments, claimedPaths: [] } satisfies ClaimedAttachments;
    }
    const planned = yield* Effect.forEach(
      input.attachments,
      Effect.fnUntraced(function* (attachment, index) {
        return attachmentIsPendingUpload(attachment)
          ? {
              ...(yield* planPendingClaim(input.threadId, attachment)),
              digest: input.digests?.[index],
            }
          : attachment;
      }),
    );
    return yield* copyPlanned(planned);
  },
);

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
  if (stagedPath === null) return yield* copyFailed(attachment);
  const sourcePath = yield* storedSource(attachment);
  yield* Effect.addFinalizer(() => releaseClaimedAttachments([stagedPath]));
  // Use a fresh mtime so a sweep cannot mistake an older source for an expired pending upload.
  yield* fileSystem.copyFile(sourcePath, stagedPath).pipe(
    Effect.mapError((cause) => copyFailed(attachment, cause)),
    Effect.uninterruptible,
  );
  const sidecar = extractedTextPath(sourcePath);
  if (yield* fileSystem.exists(sidecar).pipe(Effect.orElseSucceed(() => false))) {
    yield* fileSystem
      .copyFile(sidecar, extractedTextPath(stagedPath))
      .pipe(Effect.ignore, Effect.uninterruptible);
  }
  return staged;
});

/** The copy a queued launch makes of its file at `index`: the same one each time it is tried. */
const launchCopy = (
  attachmentsDir: string,
  threadId: string,
  launchKey: string,
  attachment: ChatAttachment,
  index: number,
) => {
  const base = createDeterministicAttachmentId(threadId, `${launchKey}:${index}`);
  if (base === null) return null;
  const name = storedName(attachment);
  const extension = attachment.type === "file" ? `-${attachmentFileExtension(name).slice(1)}` : "";
  const copy = { ...attachment, name, id: ChatAttachmentId.make(`${base}${extension}`) };
  const finalPath = resolveAttachmentPath({ attachmentsDir, attachment: copy });
  return finalPath === null ? null : { attachment: copy, finalPath };
};

/**
 * Plans the copies a launch owns: one of each upload and of each file another thread stores, which
 * one message may name more than once. Refuses what could never start, without copying anything.
 */
const planLaunchCopies = Effect.fn("AttachmentClaims.planLaunchCopies")(function* (
  threadId: string,
  attachments: ReadonlyArray<ChatAttachment>,
  launchKey: string | undefined,
) {
  yield* validateAttachmentLimits(attachments);
  if (hasDuplicates(attachments.filter(attachmentIsPendingUpload))) return yield* duplicateIds();
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const ownSegment = toSafeThreadAttachmentSegment(threadId);
  let copiedBytes = 0;
  const planned = yield* Effect.forEach(
    attachments,
    Effect.fnUntraced(function* (attachment, index) {
      let claim: PlannedCopy;
      if (attachmentIsPendingUpload(attachment)) {
        claim = yield* planPendingClaim(threadId, attachment);
      } else {
        if (parseThreadSegmentFromAttachmentId(attachment.id) === ownSegment) return attachment;
        const currentPath = yield* storedSource(attachment);
        const id = createAttachmentId(
          threadId,
          attachment.type === "file" ? attachmentFileExtension(attachment.name) : undefined,
        );
        const copy = id === null ? null : { ...attachment, id: ChatAttachmentId.make(id) };
        const finalPath =
          copy === null ? null : resolveAttachmentPath({ attachmentsDir, attachment: copy });
        if (copy === null || finalPath === null) return yield* copyFailed(attachment);
        copiedBytes += attachment.sizeBytes;
        claim = { currentPath, finalPath, attachment: copy };
      }
      if (launchKey === undefined) return claim;
      const named = launchCopy(attachmentsDir, threadId, launchKey, claim.attachment, index);
      return named === null ? claim : { ...claim, ...named };
    }),
    { concurrency: 1 },
  );
  if (copiedBytes > LAUNCH_COPY_MAX_BYTES) {
    return yield* new AttachmentClaimError({
      message: "Files from other chats can total up to 500 MiB per launch. Forward fewer files.",
      reason: "source",
    });
  }
  return { planned, copiedBytes };
});

/** Refuses now what a launch's copies would refuse when it starts. */
export const checkLaunchAttachments = (
  threadId: string,
  attachments: ReadonlyArray<ChatAttachment>,
) => planLaunchCopies(threadId, attachments, undefined).pipe(Effect.asVoid);

/** Gives a launch its own copies. With `launchKey`, trying again replaces the copies it made. */
export const claimLaunchAttachments = Effect.fn("AttachmentClaims.claimLaunchAttachments")(
  function* (threadId: string, attachments: ReadonlyArray<ChatAttachment>, launchKey?: string) {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const { planned, copiedBytes } = yield* planLaunchCopies(threadId, attachments, launchKey);
    if (copiedBytes > 0 && !(yield* reserveDiskSpace(attachmentsDir, copiedBytes))) {
      return yield* diskFull();
    }
    return yield* copyPlanned(planned);
  },
  Effect.scoped,
);

/** Removes the copies `claimLaunchAttachments` made under this key, such as before a crash. */
export const releaseLaunchCopies = Effect.fn("AttachmentClaims.releaseLaunchCopies")(function* (
  threadId: string,
  attachments: ReadonlyArray<ChatAttachment>,
  launchKey: string,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  yield* releaseClaimedAttachments(
    attachments.flatMap((attachment, index) => {
      const copy = launchCopy(attachmentsDir, threadId, launchKey, attachment, index);
      return copy === null ? [] : [copy.finalPath];
    }),
  );
});
