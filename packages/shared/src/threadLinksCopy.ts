import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  formatHostedThreadLink,
  formatThreadLink,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkLabelText,
  type ParsedThreadLinks,
  type ThreadLink,
} from "./threadLinks.ts";

/** @public */
export function unknownThreadLinkLabel(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
  resolve: M = mSource,
): string {
  return link.environmentId === null || link.environmentId === messageEnvironmentId
    ? resolve(msg("Thread no longer available"))
    : resolve(msg("Thread on another machine"));
}

/**
 * Writes each link with its thread's current title. A link `title` cannot resolve becomes
 * plain text, except a labeled v1 link, which may open elsewhere.
 */
export function relabelThreadLinks(
  markdown: string | ParsedThreadLinks,
  messageEnvironmentId: EnvironmentId,
  title: (
    ref: ScopedThreadRef,
    label: string | undefined,
    written: ThreadLink,
  ) => string | undefined,
  resolve: M = mSource,
  options?: { readonly preserveHosted: boolean },
): string {
  return replaceThreadLinks(markdown, (written, label) => {
    // A title is plain text; the written label is Markdown, read as text so it is escaped once.
    const text = label === undefined ? undefined : threadLinkLabelText(label);
    for (const ref of threadLinkCandidates(written, messageEnvironmentId)) {
      const current = title(ref, text, written);
      if (current === undefined) continue;
      const label = current.trim() || text || ref.threadId;
      if (options?.preserveHosted && written.hosted) return formatHostedThreadLink(ref, label);
      return formatThreadLink(
        { environmentId: written.environmentId, threadId: ref.threadId },
        label,
      );
    }
    if (label !== undefined && written.environmentId === null) return undefined;
    return label?.trim() || unknownThreadLinkLabel(written, messageEnvironmentId, resolve);
  });
}
