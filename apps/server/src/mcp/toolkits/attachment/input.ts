import { AgentChatFileAttachment, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";

const file = AgentChatFileAttachment.fields;
// Keep the advertised shape flat. Pending uploads still require their type-specific metadata.
const uploadMetadata = Schema.Union([
  ChatImageAttachment.mapFields(Struct.omit(["source"])),
  AgentChatFileAttachment,
]);

export const decodeMcpUpload = Schema.decodeUnknownOption(uploadMetadata);

export const McpAttachmentInput = Schema.Struct({
  id: file.id,
  sourceThreadId: Schema.optional(ThreadId),
  type: Schema.optional(Schema.Literals(["image", "file"])),
  name: Schema.optional(file.name),
  mimeType: Schema.optional(file.mimeType),
  sizeBytes: Schema.optional(NonNegativeInt),
  source: Schema.optional(Schema.Unknown),
});

export type McpAttachmentInput = typeof McpAttachmentInput.Type;
