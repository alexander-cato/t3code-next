import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({ readCacheFile: async () => undefined, writeCacheFile: async () => {} }),
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const { addComposerDraftRecord, composerDraftContext } = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps an earlier failure separate even after the newer draft is sent", async () => {
  const { appAtomRegistry } = await import("./registry.ts");
  const {
    clearComposerDraft,
    deferFailedDraft,
    failedDraftsAtom,
    readComposerDraft,
    setComposerDraftText,
  } = await import("./composerDrafts.ts");
  const key = "two-sends";
  const record = threadContextRecord(ref, "First");
  const first = {
    text: formatComposerContextReference(record),
    records: [record],
    attachments: [
      {
        id: "one",
        kind: "image",
        path: "one.png",
        name: "one.png",
        mimeType: "image/png",
        sizeBytes: 1,
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
  } as const;
  clearComposerDraft(key);
  const cleared = readComposerDraft(key);
  setComposerDraftText(key, "Second");
  clearComposerDraft(key);
  const latest = readComposerDraft(key);
  expect(deferFailedDraft(key, cleared, first, false)).toBe(true);
  expect(readComposerDraft(key)).toBe(latest);
  expect(appAtomRegistry.get(failedDraftsAtom(key))).toEqual([first]);
  expect(
    deferFailedDraft(key, latest, { text: "Second", records: [], attachments: [] }, false),
  ).toBe(false);
});
