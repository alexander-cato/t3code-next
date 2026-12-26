import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import type { PickedAttachment } from "app-t3uikit";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";

export const SavedDraftAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

/** Delete each cached file once, unless a surviving draft still references it. */
export function discardAttachmentFiles(
  attachments: ReadonlyArray<PickedAttachment>,
  retained: ReadonlyArray<PickedAttachment> = [],
): void {
  const paths = new Set(attachments.flatMap(({ path, thumbnailPath }) => [path, thumbnailPath]));
  paths.delete("");
  for (const { path, thumbnailPath } of retained) {
    paths.delete(path);
    paths.delete(thumbnailPath);
  }
  for (const path of paths) {
    void t3Platform()
      .removeCacheFiles(path)
      .catch(() => undefined);
  }
}
