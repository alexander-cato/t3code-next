import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  normalizeWikiTitle,
  renderWikiLinks,
  resolveWikiLink,
  wikiLinkFor,
  wikiLinkQueryAt,
} from "@t3tools/client-runtime/wiki-links";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { THREAD_NOTE_MAX_LENGTH, type ThreadMessagePin } from "@t3tools/contracts/threadNotes";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { BotIcon, LinkIcon, PinOffIcon, UserIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { openAssistantCitation, sideChatParentId } from "~/lib/assistantCitationNavigation";
import { useQuietThreadShells, useThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { threadNotesEnvironment } from "~/state/threadNotes";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { pinCitation } from "./threadNotes.logic";

const SAVE_DELAY_MS = 600;
const SUGGESTIONS_SHOWN = 6;

type SaveState = "idle" | "saving" | "saved" | "failed";

/** The thread's note with `[[title]]` links, its pinned messages, and the notes that link to it. */
export function ThreadNotesPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const query = useEnvironmentQuery(
    threadNotesEnvironment.notes({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const snapshot = query.data;
  const shell = useThreadShell(threadRef);
  const environmentThreads = useQuietThreadShells().filter(
    (thread) =>
      thread.environmentId === threadRef.environmentId &&
      thread.deletedAt === null &&
      isListedThreadLineage(thread.lineage),
  );
  const setBody = useAtomCommand(threadNotesEnvironment.setBody, { reportFailure: false });
  const unpin = useAtomCommand(threadNotesEnvironment.unpin, "thread message unpin");
  const [draft, setDraft] = useState<string | null>(null);
  // Null shows a saved note as Markdown and an empty one as the editor.
  const [mode, setMode] = useState<"edit" | "preview" | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [linkQuery, setLinkQuery] = useState<{ start: number; query: string } | null>(null);
  const [highlighted, setHighlighted] = useState(0);
  const draftRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const body = draft ?? snapshot?.body ?? "";
  const showPreview =
    mode === "preview" || (mode === null && draft === null && body.trim().length > 0);

  const save = async () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    const text = draftRef.current;
    if (text === null) return;
    setSaveState("saving");
    const result = await setBody({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, body: text },
    });
    if (result._tag === "Failure") {
      setSaveState("failed");
      return;
    }
    setSaveState("saved");
    // Edits made while this save was in flight stay in the draft for the next one.
    if (draftRef.current === text) {
      draftRef.current = null;
      setDraft(null);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends an edit still waiting on its debounce when the panel closes, so closing never loses typing
  useEffect(
    () => () => {
      if (timerRef.current !== null) void save();
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs once per mounted thread; save reads refs
    [],
  );

  const suggestions =
    linkQuery === null
      ? []
      : environmentThreads
          .filter(
            (thread) =>
              thread.id !== threadRef.threadId &&
              normalizeWikiTitle(thread.title).includes(normalizeWikiTitle(linkQuery.query)),
          )
          .slice(0, SUGGESTIONS_SHOWN);

  const updateDraft = (value: string, cursor: number) => {
    draftRef.current = value;
    setDraft(value);
    // Typing keeps the editor open after the save clears the draft.
    setMode("edit");
    setSaveState("idle");
    setLinkQuery(wikiLinkQueryAt(value, cursor));
    setHighlighted(0);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void save(), SAVE_DELAY_MS);
  };

  const insertLink = (title: string) => {
    const textarea = textareaRef.current;
    if (linkQuery === null || textarea === null) return;
    const cursor = textarea.selectionStart;
    const link = `${wikiLinkFor(title)} `;
    const next = `${body.slice(0, linkQuery.start)}${link}${body.slice(cursor)}`;
    updateDraft(next, linkQuery.start + link.length);
    setLinkQuery(null);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(linkQuery.start + link.length, linkQuery.start + link.length);
    });
  };

  const previewMarkdown = renderWikiLinks(body, (title) => {
    const target = resolveWikiLink(title, environmentThreads);
    return target === null
      ? null
      : formatThreadLink({ environmentId: threadRef.environmentId, threadId: target.id }, title);
  });

  const openPin = (pin: ThreadMessagePin) => {
    const citation = pinCitation(threadRef, pin);
    if (citation === null) return;
    openAssistantCitation(navigate, citation, sideChatParentId(shell));
  };

  const removePin = (pin: ThreadMessagePin) =>
    void unpin({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, messageId: pin.messageId },
    });

  const saveLabel =
    saveState === "saving"
      ? gt`Saving…`
      : saveState === "saved"
        ? gt`Saved`
        : saveState === "failed"
          ? gt`Not saved. Edit again to retry.`
          : null;

  if (query.error !== null && snapshot === null) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        <T>Notes could not load.</T> {query.error}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto p-3" data-thread-notes-panel>
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h2 className="min-w-0 flex-1 text-sm font-medium">
            <T>Note</T>
          </h2>
          {saveLabel ? (
            <span aria-live="polite" className="text-xs text-muted-foreground">
              {saveLabel}
            </span>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            aria-pressed={showPreview}
            onClick={() => setMode(showPreview ? "edit" : "preview")}
          >
            {showPreview ? gt({ context: "verb, edit the note" })`Edit` : gt`Preview`}
          </Button>
        </div>
        {showPreview ? (
          body.trim().length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>This thread has no note yet.</T>
            </p>
          ) : (
            <div className="min-w-0 text-sm">
              <ChatMarkdown
                text={previewMarkdown}
                cwd={undefined}
                environmentId={threadRef.environmentId}
                threadRef={threadRef}
              />
            </div>
          )
        ) : (
          <div className="relative">
            <Textarea
              ref={textareaRef}
              value={body}
              rows={6}
              maxLength={THREAD_NOTE_MAX_LENGTH}
              placeholder={gt`Write anything worth keeping. Type [[ to link another thread.`}
              aria-label={gt`Thread note`}
              onChange={(event) =>
                updateDraft(event.currentTarget.value, event.currentTarget.selectionStart)
              }
              onBlur={() => {
                if (timerRef.current !== null) void save();
                setLinkQuery(null);
              }}
              onKeyDown={(event) => {
                if (suggestions.length === 0 || event.nativeEvent.isComposing) return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  setHighlighted(
                    (index) => (index + step + suggestions.length) % suggestions.length,
                  );
                } else if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  insertLink(suggestions[Math.min(highlighted, suggestions.length - 1)]!.title);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setLinkQuery(null);
                }
              }}
            />
            {suggestions.length > 0 ? (
              <ul
                role="listbox"
                aria-label={gt`Threads to link`}
                className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-lg border bg-popover p-1 shadow-md"
              >
                {suggestions.map((thread, index) => (
                  <li
                    key={thread.id}
                    role="option"
                    aria-selected={index === highlighted}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm aria-selected:bg-accent"
                    onPointerDown={(event) => {
                      event.preventDefault();
                      insertLink(thread.title);
                    }}
                  >
                    <LinkIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 truncate">{thread.title}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </section>

      <section className="mt-5 flex flex-col gap-1">
        <h2 className="text-sm font-medium">
          <T>Pinned messages</T>
        </h2>
        {snapshot === null || snapshot.pins.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>Pin a message from its actions to keep it here.</T>
          </p>
        ) : (
          <ul className="flex flex-col">
            {snapshot.pins.map((pin) => (
              <li key={pin.messageId} className="group flex items-start gap-1">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-1.5 py-1 text-left text-sm hover:bg-accent"
                  onClick={() => openPin(pin)}
                >
                  {pin.role === "assistant" ? (
                    <BotIcon
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : (
                    <UserIcon
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className="line-clamp-3 min-w-0">
                    {pin.excerpt.length > 0 ? pin.excerpt : gt`Message with no text`}
                  </span>
                </button>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Unpin message`}
                  onClick={() => removePin(pin)}
                >
                  <PinOffIcon aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {snapshot !== null && snapshot.backlinks.length > 0 ? (
        <section className="mt-5 flex flex-col gap-1">
          <h2 className="text-sm font-medium">
            <T>Linked from</T>
          </h2>
          <ul className="flex flex-col">
            {snapshot.backlinks.map((backlink) => (
              <li key={backlink.threadId}>
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm hover:bg-accent"
                  onClick={() => {
                    const ref = scopeThreadRef(threadRef.environmentId, backlink.threadId);
                    void navigate({ to: "/$environmentId/$threadId", params: ref });
                  }}
                >
                  <LinkIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 truncate">{backlink.title}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
