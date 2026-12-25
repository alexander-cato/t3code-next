import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  deriveTimelineMinimapItems,
  markdownPlainText,
  resolveTimelineMinimapPreview,
} from "./timelineMinimapItems";

it("keeps automated turns out of navigation and their replies out of personal previews", () => {
  const createdAt = "2026-01-01T00:00:00Z";
  const message = (
    text: string,
    role: "assistant" | "user",
    createdBy: "agent" | "user",
    runId: RunId | null = null,
  ) => ({
    kind: "message" as const,
    id: text,
    createdAt,
    message: {
      id: MessageId.make(text),
      role,
      text,
      createdBy,
      createdAt,
      updatedAt: createdAt,
      runId,
      streaming: false,
    },
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
  });
  const a = RunId.make("a");
  const b = RunId.make("b");
  const prompt = message("First", "user", "user", a);
  const answer = message("Answer", "assistant", "agent", a);
  const other = message("Other", "assistant", "agent", b);
  expect(deriveTimelineMinimapItems([prompt, answer, other])[0]?.assistantText).toBe("Answer");
  expect(deriveTimelineMinimapItems([prompt, other])[0]?.assistantText).toBeNull();
  expect(
    deriveTimelineMinimapItems([
      prompt,
      answer,
      message("Steer", "user", "user", a),
      message("Second", "assistant", "agent", a),
    ]).map((item) => item.assistantText),
  ).toEqual(["Answer", "Second"]);
  const rows = [
    message("First", "user", "user"),
    message("Answer", "assistant", "agent"),
    message("Update", "user", "agent"),
    message("Automatic reply", "assistant", "agent"),
    message("Next", "user", "user"),
  ];
  expect(deriveTimelineMinimapItems(rows)).toEqual([
    { id: "First", rowIndex: 0, userText: "First", assistantText: "Answer" },
    { id: "Next", rowIndex: 4, userText: "Next", assistantText: null },
  ]);
});

describe("resolveTimelineMinimapPreview", () => {
  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "Array[int](0) misses on a cold start.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
      comment: "why *twice*?",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("init"),
      label: "__init__.py",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this **now**?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "Array[int](0) misses on a cold start. Comment: why *twice*? Where do __init__.py and math.ts cover this now?",
    );
  });
  it("keeps single tildes as the user message bubble shows them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "Deploy takes 2~3 days, review 4~5 days",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Deploy takes 2~3 days, review 4~5 days");
  });
  it("leaves out a GitHub alert marker the message shows as the callout's label", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "> [!NOTE]  \n> Run the tests first.",
      assistantText: "Done.\n\n> [!warning]\n> The cache is cold.\n\n> [!TIP] Keep this.",
    });
    expect(preview?.userText).toBe("Run the tests first.");
    expect(preview?.assistantText).toBe("Done. The cache is cold. [!TIP] Keep this.");
    expect(markdownPlainText("> \\[!NOTE\\]\n> Literal.")).toBe("[!NOTE] Literal.");
  });
  it("runs the text inside inline HTML together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Press <kbd><kbd>Ctrl</kbd>+<kbd>C</kbd></kbd>, then <b>`vp test`.</b>",
    });
    expect(preview?.assistantText).toBe("Press Ctrl+C, then vp test.");
  });
  it("previews Codex citations, follow-ups and templates as the chip and label they show", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText:
        'Is <div class="x"> in :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} or `:codex-file-citation{path="/a.ts"}`?',
      assistantText:
        'See :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} and :codex-followup[**run** `vp test`]{prompt="Run the tests"}.\n\n::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/skills/hello" display_name="Hello World" artifact_kind="document"}',
    });
    expect(preview?.userText).toBe(
      'Is <div class="x"> in app.ts or :codex-file-citation{path="/a.ts"}?',
    );
    expect(preview?.assistantText).toBe(
      "See app.ts and run vp test. Hello World (Document template)",
    );
  });

  it("runs the text inside u, mark and small together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "<mark>**Note**: run</mark> <u>`vp test`.</u> <small>See *docs*.</small>",
    });
    expect(preview?.assistantText).toBe("Note: run vp test. See docs.");
  });

  it("runs the text inside a details summary together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "<details>\n<summary>Test output (<code>vp test</code>)</summary>\n\nAll 12 tests passed.\n\n</details>",
    });
    expect(preview?.assistantText).toBe("Test output (vp test) All 12 tests passed.");
  });

  it("runs the text inside a definition list's terms and details together", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "<dl>\n<dt><code>--force</code>:</dt>\n<dd>Skips the <b>check</b>.</dd>\n</dl>",
    });
    expect(preview?.assistantText).toBe("--force: Skips the check.");
  });

  it("keeps raised and lowered numbers apart from the digits before them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Capacity is 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>",
    });
    expect(preview?.assistantText).toBe("Capacity is 10⁶ rows of H₂O, decay 10⁻³");
  });

  it("keeps paragraphs inside a definition's details apart", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "<dl><dt>Term</dt><dd><p>One.</p><p>Two.</p></dd></dl>",
    });
    expect(preview?.assistantText).toBe("Term One. Two.");
  });

  it("keeps task list markers, as copied text does", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "- [x] Ship it\n- [ ] Tell people",
      assistantText: "- [x] Tests\n\n- [ ] Docs",
    });
    expect(preview?.userText).toBe("[x] Ship it [ ] Tell people");
    expect(preview?.assistantText).toBe("[x] Tests [ ] Docs");
  });

  it("keeps adjacent badge labels apart, linked or not", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
    });
    expect(preview?.assistantText).toBe("build coverage license");
  });
});
