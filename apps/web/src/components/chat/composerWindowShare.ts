import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type HostComputerUseShareResult } from "@t3tools/contracts/hostComputerUse";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import { type WindowContextRecord } from "@t3tools/contracts/composerContext";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { mSource, msg } from "gt-react";
import * as Atom from "effect/reactivity/Atom";

import type { ComposerSubmissionIntent } from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { composerDraftContentChanged } from "./composerSend.logic";
import { getHostComputerUseBridge } from "../settings/ComputerUseSettings.logic";

type Refusal =
  | Exclude<HostComputerUseShareResult["status"], "shared" | "already-shared">
  | "guest-link"
  | "limited-thread"
  | "other-machine"
  | "several-models"
  | "side-chat"
  | "failed";

export interface WindowShareNotice {
  readonly prompt: string;
  readonly refusal: Refusal;
  readonly app: string;
  readonly contextId: string;
  readonly detail: string | null;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
}

export const windowShareNoticesAtom = Atom.make<Readonly<Record<string, WindowShareNotice>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("web-window-share-notices"));

/** Prompts the user chose to send without sharing, each for one send. */
const waivers = new Map<string, string>();

export function dismissWindowShareNotice(target: ComposerThreadTarget): void {
  const key = composerTargetKey(target);
  const { [key]: dismissed, ...rest } = appAtomRegistry.get(windowShareNoticesAtom);
  if (dismissed) appAtomRegistry.set(windowShareNoticesAtom, rest);
}

export function sendNextWithoutSharing(target: ComposerThreadTarget, prompt: string): void {
  waivers.set(composerTargetKey(target), prompt);
}

/** The picks behind one send. Settle it on every way out, so a share never outlives a failed send. */
export class SendWindowShare {
  #mentionIds: ReadonlyArray<string> = [];
  #sent = false;

  hold(mentionIds: ReadonlyArray<string>): void {
    this.#mentionIds = mentionIds;
  }

  sent(): void {
    this.#sent = true;
  }

  settle(): void {
    if (this.#mentionIds.length === 0) return;
    const bridge = getHostComputerUseBridge();
    const settled = this.#sent
      ? bridge?.dropMentions?.(this.#mentionIds)
      : bridge?.cancelMentions?.(this.#mentionIds);
    settled?.catch(() => undefined);
  }
}

/** Runs a send with its own share, settled however the send ends. */
export async function withWindowShare(
  send: (share: SendWindowShare) => Promise<void>,
): Promise<void> {
  const share = new SendWindowShare();
  try {
    await send(share);
  } finally {
    share.settle();
  }
}

/**
 * Asks to share the window a message mentions, before the message goes. While "blocked", the draft
 * stays as it is, under a notice saying why. A client that cannot share this
 * Mac's windows sends the mention as text.
 */
export async function shareMentionedWindows(input: {
  readonly share: SendWindowShare;
  readonly target: ComposerThreadTarget;
  /** The draft's text, which the notice and "send without sharing" belong to. */
  readonly prompt: string;
  readonly records: ReadonlyArray<WindowContextRecord>;
  readonly environmentId: EnvironmentId;
  /** The desktop app's own server, the only one this Mac's windows can go to. */
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly refusal: "several-models" | "side-chat" | null;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  readonly m: MessageResolver;
}): Promise<"ready" | "blocked" | "draft-changed"> {
  const { target, prompt, share } = input;
  const key = composerTargetKey(target);
  const waived = waivers.get(key) === prompt;
  waivers.delete(key);
  dismissWindowShareNotice(target);
  const bridge = getHostComputerUseBridge();
  const mentioned = new Set(collectInlineContextIds(prompt));
  const records = input.records.filter((record) => mentioned.has(record.contextId));
  const [record] = records;
  if (!bridge?.shareMentions || !record) return "ready";
  share.hold(records.map(({ contextId }) => contextId));
  if (waived) return "ready";

  const refuse = (refusal: Refusal, detail: string | null = null) => {
    appAtomRegistry.set(windowShareNoticesAtom, {
      ...appAtomRegistry.get(windowShareNoticesAtom),
      [key]: {
        prompt,
        refusal,
        app: record.app,
        contextId: record.contextId,
        detail,
        dispatchMode: input.dispatchMode,
        submissionIntent: input.submissionIntent,
      },
    });
    return "blocked" as const;
  };
  if (input.refusal !== null) return refuse(input.refusal);
  if (input.primaryEnvironmentId !== input.environmentId) return refuse("other-machine");
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  const shell = readThreadShell(threadRef);
  const detail = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef));
  if (detail?.projection.thread.guestShare) return refuse("guest-link");
  if (shell?.linkOrigin && linkOriginIsFenced(shell.linkOrigin)) return refuse("limited-thread");
  if (records.length > 1) return refuse("too-many");

  const readDraft = () => useComposerDraftStore.getState().getComposerDraft(target);
  const draftBefore = readDraft();
  try {
    const { status } = await bridge.shareMentions({
      mentionIds: [record.contextId],
      threadId: input.threadId,
      threadTitle: input.threadTitle,
    });
    if (status !== "shared" && status !== "already-shared") return refuse(status);
  } catch (error) {
    return refuse("failed", thrownErrorMessage(error, input.m));
  }
  return composerDraftContentChanged(draftBefore, readDraft()) ? "draft-changed" : "ready";
}

/** What the notice says, and whether asking again could work without another pick. */
export function windowShareNoticeCopy(
  { refusal, app, detail }: Pick<WindowShareNotice, "refusal" | "app" | "detail">,
  resolve: MessageResolver = mSource,
): {
  readonly title: string;
  readonly description: string;
  readonly next: "ask-again" | "choose" | null;
} {
  const title = resolve(msg`${{ app }} wasn't shared, so your message wasn't sent.`);
  switch (refusal) {
    case "declined":
      return { title, description: "", next: "ask-again" };
    case "not-asked":
      return {
        title,
        description: resolve(msg("CCode has to be in front to ask you.")),
        next: "ask-again",
      };
    case "failed":
      return { title, description: detail ?? "", next: "ask-again" };
    case "window-gone":
      return {
        title,
        description: resolve(msg("The window is closed, minimized or on another Space.")),
        next: "choose",
      };
    case "not-picked":
      return {
        title,
        description: resolve(msg("This mention is from an earlier message or was pasted.")),
        next: "choose",
      };
    case "off":
      return { title, description: resolve(msg("Computer use is off.")), next: "choose" };
    case "permissions":
      return {
        title,
        description: resolve(msg("Computer use needs a permission in System Settings.")),
        next: "choose",
      };
    case "too-many":
      return {
        title: resolve(msg("Your message mentions more than one window, so it wasn't sent.")),
        description: resolve(msg("One window can be shared at a time. Remove the others.")),
        next: null,
      };
    case "guest-link":
      return {
        title,
        description: resolve(msg("Close this chat's guest link to share a window with it.")),
        next: "ask-again",
      };
    case "limited-thread":
      return {
        title,
        description: resolve(msg("Another computer started this chat with limited access.")),
        next: null,
      };
    case "other-machine":
      return {
        title,
        description: resolve(msg("This chat runs on another computer.")),
        next: null,
      };
    case "several-models":
      return {
        title,
        description: resolve(msg("A window goes to one chat. Choose one model to share it.")),
        next: null,
      };
    case "side-chat":
      return {
        title,
        description: resolve(msg("Windows can't be shared with a new side chat.")),
        next: null,
      };
  }
}
