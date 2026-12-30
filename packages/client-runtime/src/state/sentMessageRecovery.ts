import { CommandId, MessageId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachment,
  ChatImageAttachment,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { SentMessageEditGuard } from "@t3tools/contracts/orchestrationV2";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { executeAtomQuery } from "./runtime.ts";

import { translatableError } from "../errors/translatable.ts";
import type { ThreadStructure } from "./models.ts";
import { decodeSavedFile } from "./savedDrafts.ts";
import { withoutRemovedScreenshots } from "../queuedRunEdit.ts";

const isRecoverableAttachment = Schema.is(Schema.Union([ChatImageAttachment, ChatFileAttachment]));

const Revision = Schema.Struct({
  state: Schema.optional(Schema.Literals(["retryable", "awaitingReceipt", "unconfirmed"])),
  threadRef: ScopedThreadRef,
  commandId: CommandId,
  messageId: MessageId,
  guard: SentMessageEditGuard,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  context: Schema.optional(OrchestrationMessageContext),
});

export type SentRevision = typeof Revision.Type;
const revisions = Schema.fromJsonString(Schema.Array(Revision));
const decode = Schema.decodeUnknownSync(revisions);
const encode = Schema.encodeSync(revisions);

export function editReceipt(projection: ThreadStructure | null, revision: SentRevision) {
  if (!projection || projection.thread.id !== revision.threadRef.threadId) return undefined;
  if (revision.guard.delivery.kind === "steer") {
    const item = projection.turnItems.find(
      (row) => row.type === "user_message" && row.messageId === revision.messageId,
    );
    if (item?.type !== "user_message") return undefined;
    if (item.status === "completed") return "accepted";
    if (item.status === "cancelled")
      return item.correctionFailure === "declined" ? "retryable" : "unconfirmed";
    return revision.state ?? "awaitingReceipt";
  }
  const message = projection.messages.find((row) => row.id === revision.messageId);
  if (revision.guard.delivery.kind === "amend") {
    return message?.lastEditCommandId === revision.commandId ? "accepted" : undefined;
  }
  return message || projection.runs.some((run) => run.userMessageId === revision.messageId)
    ? "accepted"
    : undefined;
}

export type RecoverableAttachment = ChatImageAttachment | ChatFileAttachment;

export type EditFileRecovery = {
  readonly omitUnavailable?: readonly ChatAttachment[];
  readonly onUnavailable?: (files: readonly ChatAttachment[]) => void;
};

/** A detached edit owns its snapshot. The queue row may already be gone or contain other files. */
export async function restoreEditFiles<File, Result extends { readonly relativeUrl: string }, E>(
  input: EditFileRecovery & {
    readonly environmentId: EnvironmentId;
    readonly attachments: readonly ChatAttachment[];
    readonly registry: AtomRegistry.AtomRegistry;
    readonly createAssetUrl: (query: {
      readonly environmentId: EnvironmentId;
      readonly input: {
        readonly resource: {
          readonly _tag: "attachment";
          readonly attachmentId: string;
          readonly fileName: string;
        };
      };
    }) => Atom.Atom<AsyncResult.AsyncResult<Result, E>>;
    readonly prepare: (attachment: RecoverableAttachment, relativeUrl: string) => Promise<File>;
    readonly release: (file: File) => void;
    readonly install: (files: readonly File[], missing: readonly ChatAttachment[]) => boolean;
  },
) {
  const files: File[] = [];
  const missing: ChatAttachment[] = [];
  let installed = false;
  try {
    if (input.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) return false;
    for (const attachment of input.attachments) {
      if (!isRecoverableAttachment(attachment)) return false;
      try {
        const asset = await executeAtomQuery(
          input.registry,
          input.createAssetUrl({
            environmentId: input.environmentId,
            input: {
              resource: {
                _tag: "attachment",
                attachmentId: attachment.id,
                fileName: attachment.name,
              },
            },
          }),
          { refresh: true, reportFailure: false },
        );
        if (asset._tag !== "Failure") {
          files.push(await input.prepare(attachment, asset.value.relativeUrl));
          continue;
        }
      } catch {
        // A file can disappear between authorization and download.
      }
      missing.push(attachment);
    }
    // Recheck every file on retry. Consent to omit one file never extends to a namesake.
    if (missing.some((file) => !input.omitUnavailable?.some((item) => item.id === file.id))) {
      input.onUnavailable?.(missing);
      return false;
    }
    installed = input.install(files, missing);
    return installed;
  } finally {
    if (!installed) for (const file of files) input.release(file);
  }
}

export function editRestoreLabel(unavailable: readonly ChatAttachment[]) {
  return unavailable.length ? msg("Restore what’s available") : msg("Restore draft");
}

export function editRestoreHint(
  occupied: boolean,
  failed: boolean,
  unavailable: readonly ChatAttachment[] = [],
  ready = true,
) {
  if (!ready) return msg("Your drafts haven’t loaded. Try restoring again.");
  if (occupied) return msg("Send or clear your current draft before restoring this edit.");
  if (unavailable.length) {
    const files = unavailable.map((file) => file.name).join(", ");
    return msg`Unavailable files (${{ files }}). You can reattach them after restoring.`;
  }
  if (failed) return msg("Could not restore the edit. Check the connection and file availability.");
  return msg("Restoring creates a draft. Nothing is sent.");
}

export function draftFromRevision(
  revision: Pick<SentRevision, "text" | "attachments" | "context">,
  missing: readonly ChatAttachment[] = [],
) {
  const text = revision.attachments.length
    ? stripAttachmentOnlyBootstrapPrompt(revision.text)
    : revision.text;
  if (!missing.length || !revision.context)
    return { text, ...(revision.context ? { context: revision.context } : {}) };
  const omitted = new Set(missing.map((file) => file.id));
  const chips = new Set<string>();
  const records = revision.context.records.filter((record) => {
    if (!("attachmentId" in record) || !omitted.has(record.attachmentId)) return true;
    chips.add(record.contextId);
    return false;
  });
  return {
    text: replaceComposerContextReferences(text, (ref) =>
      chips.has(ref.contextId) ? "" : ref.source,
    ),
    context: { ...revision.context, records: withoutRemovedScreenshots(records) },
  };
}

export function savedEditDescription(revision: SentRevision) {
  switch (revision.state) {
    case "retryable":
      return msg("This edit wasn’t sent. Review it here or reopen the original message.");
    case "awaitingReceipt":
      return msg("Waiting for the provider to confirm your correction.");
    default:
      return msg("Delivery is unconfirmed. Check the thread before trying again.");
  }
}

function belongsTo(row: SentRevision, ref: ScopedThreadRef) {
  return (
    row.threadRef.environmentId === ref.environmentId && row.threadRef.threadId === ref.threadId
  );
}

/** The ordinary composer is independent. A failed or interrupted send never writes into it. */
export function createSentEditRecovery(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly read: () => Promise<string | undefined>;
  readonly write: (contents: string) => Promise<void>;
  /** Keeps one copy of contents that cannot be decoded. Empty contents erase that copy. */
  readonly setAside: (contents: string) => Promise<void>;
  readonly subscribe?: (refresh: () => void) => () => void;
  readonly exclusive?: (change: () => Promise<void>) => Promise<void>;
}) {
  const pending = Atom.make<readonly SentRevision[]>([]).pipe(Atom.keepAlive);
  const sending = new Set<CommandId>();
  const restoring = new Set<CommandId>();
  const removals = new Map<EnvironmentId, number>();
  let writes = Promise.resolve();

  function update(change: (rows: readonly SentRevision[]) => readonly SentRevision[]) {
    const apply = async () => {
      const raw = await input.read();
      const saved = await decodeSavedFile(raw, decode, input.setAside);
      const rows = saved ?? [];
      const next = change(rows);
      if (next !== rows || (raw !== undefined && !saved)) await input.write(encode(next));
      input.registry.set(
        pending,
        next.filter((row) => !sending.has(row.commandId)),
      );
    };
    const result = writes.then(() => (input.exclusive ? input.exclusive(apply) : apply()));
    writes = result.catch(() => {});
    return result;
  }

  function remove(matches: (row: SentRevision) => boolean) {
    return update((rows) => (rows.some(matches) ? rows.filter((row) => !matches(row)) : rows));
  }

  const dismiss = (revision: SentRevision) => remove((row) => row.commandId === revision.commandId);

  function mark(revision: SentRevision, state: SentRevision["state"]) {
    return update((rows) => {
      const current = rows.find((row) => row.commandId === revision.commandId);
      // A second window may still project a pending item after the first recorded a rejection.
      if (
        !current ||
        !state ||
        current.state === state ||
        current.state === "retryable" ||
        (current.state === "unconfirmed" && state === "awaitingReceipt")
      )
        return rows;
      return rows.map((row) => (row === current ? { ...row, state } : row));
    });
  }

  const load = () => update((rows) => rows);
  return {
    pending,
    async restore(revision: SentRevision, prepare: (current: () => boolean) => Promise<boolean>) {
      const current = () =>
        input.registry
          .get(pending)
          .some((row) => row.commandId === revision.commandId && row.state === revision.state);
      if (!current() || revision.state === "awaitingReceipt" || restoring.has(revision.commandId))
        return false;
      restoring.add(revision.commandId);
      try {
        return await prepare(current);
      } catch {
        return false;
      } finally {
        restoring.delete(revision.commandId);
      }
    },
    mark,
    load,
    subscribe: () => input.subscribe?.(() => void load().catch(() => {})),
    dismiss,
    clearEnvironment(environmentId: EnvironmentId) {
      removals.set(environmentId, (removals.get(environmentId) ?? 0) + 1);
      // Nothing tells whose text the damaged copy holds, so removing any environment erases it.
      return remove((row) => row.threadRef.environmentId === environmentId).finally(() =>
        input.setAside(""),
      );
    },
    forThread(rows: readonly SentRevision[], ref: ScopedThreadRef) {
      return rows.find((row) => belongsTo(row, ref));
    },
    async save(revision: SentRevision, supersedes?: CommandId) {
      const { threadRef, commandId } = revision;
      const { environmentId } = threadRef;
      const before = removals.get(environmentId);
      sending.add(commandId);
      let conflict = false;
      try {
        await update((rows) => {
          const current = rows.find((row) => belongsTo(row, threadRef));
          if (!current && supersedes === undefined) return [...rows, revision];
          if (
            current &&
            current.commandId === supersedes &&
            current.state === "retryable" &&
            current.guard.sourceMessageId === revision.guard.sourceMessageId &&
            current.guard.sourceUpdatedAt === revision.guard.sourceUpdatedAt
          ) {
            return rows.map((row) => (row === current ? revision : row));
          }
          conflict = true;
          return rows;
        });
      } catch {
        sending.delete(commandId);
        throw translatableError(msg("Could not save your edit, so it was not sent."));
      }
      if (conflict || before !== removals.get(environmentId)) {
        sending.delete(commandId);
        throw translatableError(msg("Check the saved edit in this thread before sending another."));
      }
      // A late failure only reveals the existing record. It cannot recreate removed data.
      return async (delivered: boolean, state?: SentRevision["state"]) => {
        sending.delete(commandId);
        if (before !== removals.get(environmentId)) return;
        if (delivered) await dismiss(revision);
        else if (state) await mark(revision, state);
        else await load();
      };
    },
  };
}
