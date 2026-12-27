import type { HostComputerUseBridge } from "@t3tools/contracts/hostComputerUse";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { windowContextRecord } from "@t3tools/shared/composerContextReferences";
import { mSource } from "gt-react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { type DraftId, composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
import { windowContextReference } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { makeFinishedWhileShared } from "../../state/computerUse";
import {
  SendWindowShare,
  sendNextWithoutSharing,
  shareMentionedWindows,
  windowShareNoticesAtom,
} from "./composerWindowShare";

const local = EnvironmentId.make("this-mac");

const target = "draft-window" as DraftId;
const notes = windowContextRecord("window_notes", "TextEdit", "Notes");
const mail = windowContextRecord("window_mail", "Mail", "Inbox");
const promptFor = (...records: (typeof notes)[]) =>
  records.map((record) => formatInlineContextReference(windowContextReference(record))).join(" ");

const bridge = {
  shareMentions: vi.fn<NonNullable<HostComputerUseBridge["shareMentions"]>>(),
  cancelMentions: vi.fn(async () => {}),
  dropMentions: vi.fn(async () => {}),
};

const send = async (
  overrides: Partial<Parameters<typeof shareMentionedWindows>[0]> = {},
  reachesThread = true,
) => {
  const share = new SendWindowShare();
  const result = await shareMentionedWindows({
    share,
    target,
    prompt: promptFor(notes),
    records: [notes],
    environmentId: local,
    primaryEnvironmentId: local,
    threadId: ThreadId.make("thread"),
    threadTitle: "Fix the notes",
    refusal: null,
    dispatchMode: "auto",
    submissionIntent: "foreground",
    m: mSource,
    ...overrides,
  });
  if (result === "ready" && reachesThread) share.sent();
  share.settle();
  return result;
};
const refusal = () =>
  appAtomRegistry.get(windowShareNoticesAtom)[composerTargetKey(target)]?.refusal ?? null;

beforeEach(() => {
  bridge.shareMentions.mockResolvedValue({ status: "shared" });
  vi.stubGlobal("window", { desktopBridge: { hostComputerUse: bridge } });
  useComposerDraftStore.getState().setPrompt(target, promptFor(notes));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  useComposerDraftStore.getState().clearComposerContent(target);
});

it("shares once with the message's thread and spends the pick when the message goes", async () => {
  expect(await send()).toBe("ready");
  expect(bridge.shareMentions).toHaveBeenCalledExactlyOnceWith({
    mentionIds: ["window_notes"],
    threadId: "thread",
    threadTitle: "Fix the notes",
  });
  expect(bridge.dropMentions).toHaveBeenCalledExactlyOnceWith(["window_notes"]);
  expect(bridge.cancelMentions).not.toHaveBeenCalled();
});

it("takes the share back when the message fails to send or changes while asking", async () => {
  await send({}, false);
  expect(bridge.cancelMentions).toHaveBeenCalledExactlyOnceWith(["window_notes"]);

  bridge.shareMentions.mockImplementationOnce(async () => {
    useComposerDraftStore.getState().setPrompt(target, "something else");
    return { status: "shared" };
  });
  expect(await send()).toBe("draft-changed");
  expect(bridge.cancelMentions).toHaveBeenCalledTimes(2);
  expect(bridge.dropMentions).not.toHaveBeenCalled();
});

it("holds a declined message, and sends it without sharing for one send only", async () => {
  bridge.shareMentions.mockResolvedValue({ status: "declined" });
  expect(await send()).toBe("blocked");
  expect(refusal()).toBe("declined");

  sendNextWithoutSharing(target, promptFor(notes));
  expect(await send()).toBe("ready");
  expect(refusal()).toBeNull();
  expect(bridge.shareMentions).toHaveBeenCalledTimes(1);
  expect(await send()).toBe("blocked");
});

it("never asks for a thread the window cannot go to, or for two windows", async () => {
  expect(await send({ environmentId: EnvironmentId.make("another-mac") })).toBe("blocked");
  expect(refusal()).toBe("other-machine");
  expect(await send({ refusal: "several-models" })).toBe("blocked");
  expect(await send({ prompt: promptFor(notes, mail), records: [notes, mail] })).toBe("blocked");
  expect(refusal()).toBe("too-many");
  expect(bridge.shareMentions).not.toHaveBeenCalled();
});

it("sends a mention as plain text from a client that cannot share", async () => {
  vi.stubGlobal("window", {});
  expect(await send()).toBe("ready");
  expect(bridge.shareMentions).not.toHaveBeenCalled();
});

it("ends a share when its chat finishes, not when a settled chat is sent a message", () => {
  const finishedWhileShared = makeFinishedWhileShared();
  expect(finishedWhileShared(undefined, false)).toBe(false);
  // Shared while still settled; the message then reopens the chat.
  expect(finishedWhileShared("first", true)).toBe(false);
  expect(finishedWhileShared("first", false)).toBe(false);
  expect(finishedWhileShared("first", true)).toBe(true);
  // A settled chat that loads late was not open before it loaded.
  expect(finishedWhileShared("late", null)).toBe(false);
  expect(finishedWhileShared("late", true)).toBe(false);
  // A new session does not inherit the last one's open chat.
  expect(finishedWhileShared("second", true)).toBe(false);
});
