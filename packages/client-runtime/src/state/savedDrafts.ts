import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A draft this build cannot decode, kept as it was saved. A list, because keys can repeat. */
export const UnreadableSavedDraft = Schema.Struct({
  key: Schema.String,
  draft: Schema.Unknown,
});
export type UnreadableSavedDraft = typeof UnreadableSavedDraft.Type;

/**
 * Decodes saved drafts one by one, so one unreadable draft cannot hide the rest. Unreadable ones
 * are saved apart from `drafts`: their composer looks empty, and its next draft would replace them.
 * Once readable, they come after the draft that took their key, for the caller to merge.
 */
export function readSavedDrafts<Draft>(
  saved: {
    readonly drafts: Readonly<Record<string, unknown>>;
    readonly unreadableDrafts?: ReadonlyArray<UnreadableSavedDraft> | undefined;
  },
  decode: (draft: unknown) => Option.Option<Draft>,
): {
  readonly drafts: ReadonlyArray<readonly [key: string, draft: Draft]>;
  readonly unreadableDrafts: ReadonlyArray<UnreadableSavedDraft>;
} {
  const drafts: Array<readonly [string, Draft]> = [];
  const unreadableDrafts: Array<UnreadableSavedDraft> = [];
  const read = (key: string, draft: unknown) => {
    const decoded = decode(draft);
    if (Option.isSome(decoded)) drafts.push([key, decoded.value]);
    else unreadableDrafts.push({ key, draft });
  };
  for (const key of Object.keys(saved.drafts)) read(key, saved.drafts[key]);
  for (const { key, draft } of saved.unreadableDrafts ?? []) read(key, draft);
  return { drafts, unreadableDrafts };
}

/** Keeps the current draft's attachments first and adds the ones only the saved draft has. */
export function mergeSavedDraftAttachments<Attachment extends { readonly id: string }>(
  current: ReadonlyArray<Attachment>,
  saved: ReadonlyArray<Attachment>,
): ReadonlyArray<Attachment> {
  const ids = new Set(current.map((attachment) => attachment.id));
  return [...current, ...saved.filter((attachment) => !ids.has(attachment.id))];
}

/**
 * Decodes a saved file, or sets damaged contents aside so the next save cannot destroy them and
 * starts empty. A failed read must throw before this: it can succeed later. `setAside` replaces its
 * earlier copy, so an empty file, which holds nothing to keep, does not call it.
 */
export async function decodeSavedFile<A>(
  raw: string | undefined,
  decode: (raw: string) => A,
  setAside: (raw: string) => Promise<void>,
): Promise<A | undefined> {
  if (raw === undefined) return undefined;
  try {
    return decode(raw);
  } catch {
    // Outside the catch, so a failed copy reads as a storage failure and keeps the file.
  }
  if (raw.trim()) await setAside(raw);
  return undefined;
}
