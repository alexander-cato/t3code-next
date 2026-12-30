import { makeQueuedRunEditStore } from "@t3tools/client-runtime/queued-run-edit";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import type { HydratedQueuedEditContext } from "../components/chat/queuedMessageEdit";
import { appAtomRegistry } from "../rpc/atomRegistry";

export interface EditingQueuedRun {
  readonly expectedUpdatedAt?: string;
  readonly expectedEditCommandId?: import("@t3tools/contracts/baseSchemas").CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly originalContextRecords: ReadonlyArray<ComposerContextRecord>;
  readonly originalPreviewAnnotations: HydratedQueuedEditContext["originalPreviewAnnotations"];
  readonly lossyAnnotationIds: HydratedQueuedEditContext["lossyAnnotationIds"];
  readonly originalModelSelection?: ModelSelection;
  readonly followsThreadSelection: boolean;
  readonly originalAttachments: ReadonlyArray<ChatAttachment>;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly originalReplyContextId?: ResponseContextRecord["contextId"] | undefined;
}

// Keyed by the route thread, so an edit survives navigating away and back.
export const queuedRunEdits = makeQueuedRunEditStore<EditingQueuedRun>({
  registry: appAtomRegistry,
  label: "web-queued-run-edits",
});
