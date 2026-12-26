import { THREAD_PIN_INPUT_MAX_LENGTH, type ThreadMessagePin } from "@t3tools/contracts/threadNotes";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const CITATION_TEXT_LENGTH = 80;

/** A citation that scrolls the timeline to a pinned message and marks its opening words. */
export function pinCitation(
  threadRef: ScopedThreadRef,
  pin: Pick<ThreadMessagePin, "messageId" | "excerpt">,
): AssistantCitation | null {
  const text = pin.excerpt.replace(/…$/, "").slice(0, CITATION_TEXT_LENGTH).trimEnd();
  if (text.trim().length === 0) return null;
  return {
    version: 1,
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    messageId: pin.messageId,
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
  };
}

/** The start of a message, enough for the one line the server keeps for its pin. */
export function pinExcerptOf(text: string): string {
  return text.slice(0, THREAD_PIN_INPUT_MAX_LENGTH);
}
