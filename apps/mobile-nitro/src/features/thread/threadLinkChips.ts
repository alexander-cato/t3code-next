import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  liveThreadTaskStatus,
  taskChipStage,
  taskChipStageLabel,
  orchestratorChatStatusLabel,
  orchestratorChatStatusColor,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createThreadLinksAtom } from "@t3tools/client-runtime/state/thread-links";
import { hasThreadLinks, threadLinkRefs } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { messageLinkTarget, threadLinkRef } from "./messageLinks.ts";
import type { MarkdownStyleVariant } from "../markdown/markdownStyle.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  FALLBACK_THREAD_TITLE,
  liveThreadLinkMarkdown,
  messageChipColor,
  messageTextColor,
  taskThreadLinkHref,
  taskThreadLinkUrls,
  THREAD_CHIP_ACCENT,
  threadLinkEntries,
  threadLinkKey,
  type ThreadLinkStatus,
  type ThreadLinkTitle,
} from "./threadLinkChips.logic.ts";

export { hasThreadLinks };

const decodeThreadKey = Schema.decodeUnknownSync(Schema.Tuple([EnvironmentId, ThreadId]));
const decodeTitlesKey = Schema.decodeUnknownSync(Schema.Array(Schema.String));

// A thread this app has not listed (omitted, archived) needs only a metadata lookup.
const threadTitleAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = decodeThreadKey(JSON.parse(key));
  return Atom.make((get): ThreadLinkTitle | null => {
    const shell = get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
    if (shell !== null) return shell.title;
    const titles = get(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId,
        input: { threadIds: [threadId] },
      }),
    );
    return AsyncResult.isSuccess(titles)
      ? (titles.value[threadId]?.title ?? (titles.waiting ? FALLBACK_THREAD_TITLE : null))
      : FALLBACK_THREAD_TITLE;
  }).pipe(Atom.withLabel(`nitro:thread-link-title:${key}`));
});

/** The titles of one message's linked threads; its key is the message's environment, then theirs. */
const threadLinkTitlesAtom = Atom.family((key: string) => {
  const [environment = "", ...refKeys] = decodeTitlesKey(JSON.parse(key));
  const environmentId = EnvironmentId.make(environment);
  const refs = refKeys.map((refKey) => ({
    refKey,
    environmentId: decodeThreadKey(JSON.parse(refKey))[0],
  }));
  return Atom.make((get) => {
    const titles = new Map<string, ThreadLinkTitle>();
    for (const ref of refs) {
      const title = get(threadTitleAtom(ref.refKey));
      if (typeof title !== "string" && ref.environmentId !== environmentId) {
        // Read only for a thread on another machine that has no title here: the machines the
        // message's environment links to, whose threads it can still open.
        const machine = offersLinkedEnvironments(
          get(serverEnvironment.configValueAtom(environmentId)),
        )
          ? AsyncResult.getOrElse(
              get(peerLinkEnvironment.names({ environmentId, input: {} })),
              () => null,
            )?.links.find((link) => link.environmentId === ref.environmentId)?.label
          : undefined;
        if (machine !== undefined) {
          titles.set(ref.refKey, { machine });
          continue;
        }
      }
      if (title !== null) titles.set(ref.refKey, title);
    }
    return titles;
  }).pipe(Atom.withLabel(`nitro:thread-link-titles:${key}`));
});

type ThreadLinkShell = { shell: EnvironmentThreadShell; stage: ReturnType<typeof taskChipStage> };

const EMPTY_THREAD_LINK_SHELLS = new Map<string, ThreadLinkShell>();
const emptyThreadLinkShellsAtom = Atom.make(EMPTY_THREAD_LINK_SHELLS);

const threadLinkShellsAtom = Atom.family((key: string) => {
  const [environment = "", ...urls] = decodeTitlesKey(JSON.parse(key));
  const environmentId = EnvironmentId.make(environment);
  const links = urls.flatMap((url) => {
    const target = messageLinkTarget(url);
    return target.kind === "thread" ? [target.link] : [];
  });
  return Atom.make((get) => {
    const shells = new Map<string, ThreadLinkShell>();
    for (const link of links) {
      const ref = threadLinkRef(link, environmentId, {
        has: (candidate) => get(environmentThreadShells.quietThreadShellAtom(candidate)) !== null,
        refs: () => get(environmentThreadShells.threadRefsAtom),
      });
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
      if (shell !== null) {
        shells.set(taskThreadLinkHref(link), {
          shell,
          stage: taskChipStage(
            shell,
            get(serverEnvironment.settingsValueAtom(shell.environmentId)),
          ),
        });
      }
    }
    return shells;
  }).pipe(Atom.withLabel(`nitro:thread-link-shells:${key}`));
});

/**
 * A message's markdown with its thread links as apps/mobile's chips: each written with its
 * thread's live title, plus their `linksJson` entries. It subscribes to those titles, so call it
 * only from a component mounted for text that `hasThreadLinks`.
 */
export function useThreadLinkChips(
  text: string,
  environmentId: EnvironmentId,
  variant?: MarkdownStyleVariant,
  liveTaskLinks = false,
): { readonly text: string; readonly linksJson: string } {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const parsed = useAtomValue(useMemo(() => createThreadLinksAtom(text), [text]));
  const key = useMemo(
    () =>
      JSON.stringify([
        environmentId,
        ...(parsed ? threadLinkRefs(parsed, environmentId).map(threadLinkKey) : []),
      ]),
    [parsed, environmentId],
  );
  const titles = useAtomValue(threadLinkTitlesAtom(key));
  const shellKey = useMemo(
    () =>
      liveTaskLinks && parsed
        ? JSON.stringify([environmentId, ...taskThreadLinkUrls(parsed)])
        : null,
    [parsed, environmentId, liveTaskLinks],
  );
  const shells = useAtomValue(
    shellKey === null ? emptyThreadLinkShellsAtom : threadLinkShellsAtom(shellKey),
  );
  const { regular, medium } = typography.nativeUiFonts;
  return useMemo(() => {
    const statuses = new Map<string, ThreadLinkStatus>();
    for (const [link, { shell, stage }] of shells) {
      const status = liveThreadTaskStatus(shell);
      const title = shell.title.trim();
      if (status === null || title === "") continue;
      const label = orchestratorChatStatusLabel(status, m);
      const stageLabel = taskChipStageLabel(stage, label, m);
      statuses.set(link, {
        color: orchestratorChatStatusColor(status),
        title,
        label: stageLabel ? `${label} · ${stageLabel}` : label,
      });
    }
    const live = parsed ? liveThreadLinkMarkdown(parsed, environmentId, titles, m, statuses) : text;
    const textColor = messageTextColor(theme, variant);
    const entries = threadLinkEntries(live, {
      color: messageChipColor(theme, THREAD_CHIP_ACCENT, textColor),
      fontFamily: medium === regular ? "" : medium,
      statuses,
      toneColor: (accent) => messageChipColor(theme, accent, textColor),
    });
    return { text: live, linksJson: entries.length === 0 ? "" : JSON.stringify(entries) };
  }, [parsed, text, environmentId, titles, shells, m, theme, variant, regular, medium]);
}
