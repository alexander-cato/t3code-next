import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadTranscript } from "@t3tools/contracts/orchestrationV2";
import type { ThreadNotesSnapshot } from "@t3tools/contracts/threadNotes";

import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { type AtomCommandResult, squashAtomCommandFailure } from "./state/runtime.ts";

/** Bumped when `thread.json` changes shape, so importers can tell exports apart. */
const THREAD_EXPORT_VERSION = 1;

export interface ThreadExportInput {
  readonly environmentId: EnvironmentId;
  readonly transcript: OrchestrationV2ThreadTranscript;
  readonly projectName: string | null;
  readonly notes: ThreadNotesSnapshot | null;
  readonly exportedAt: string;
}

const encodeTranscript = Schema.encodeSync(OrchestrationV2ThreadTranscript);

/** A filesystem-safe name from the thread title, never empty. */
export function threadExportFileName(title: string, exportedAt: string): string {
  const normalized = title.normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "-");
  const start = normalized.startsWith("-") ? 1 : 0;
  const end = normalized.endsWith("-") ? normalized.length - 1 : normalized.length;
  const slug = normalized.slice(start, Math.min(end, start + 60)).toLowerCase();
  return `${slug.length === 0 ? "thread" : slug}-${exportedAt.slice(0, 10)}.zip`;
}

function fenced(text: string, language = ""): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function heading(label: string, at: DateTime.Utc | null): string {
  return at === null ? `## ${label}` : `## ${label} · ${DateTime.formatIso(at)}`;
}

/**
 * The conversation as Markdown for reading: messages, plans, todo lists, commands and file changes.
 * Reasoning and tool plumbing stay in `thread.json`.
 */
export function threadExportMarkdown(input: ThreadExportInput): string {
  const { transcript } = input;
  const lines: string[] = [`# ${transcript.title.trim() || "Untitled thread"}`, ""];
  lines.push(`- Thread: \`${transcript.threadId}\``);
  lines.push(`- Environment: \`${input.environmentId}\``);
  if (input.projectName !== null) lines.push(`- Project: ${input.projectName}`);
  lines.push(`- Exported: ${input.exportedAt}`, "");
  const note = input.notes?.body.trim() ?? "";
  if (note.length > 0) lines.push("## Notes", "", note, "");
  if ((input.notes?.pins.length ?? 0) > 0) {
    lines.push("## Pinned messages", "");
    for (const pin of input.notes!.pins) lines.push(`- **${pin.role}:** ${pin.excerpt}`);
    lines.push("");
  }
  for (const { item } of transcript.items) {
    const at = item.startedAt ?? item.completedAt ?? item.updatedAt;
    switch (item.type) {
      case "user_message":
        if (item.text.trim().length === 0 && item.attachments.length === 0) break;
        lines.push(heading("User", at), "", item.text);
        for (const attachment of item.attachments) lines.push(`- Attachment: ${attachment.name}`);
        lines.push("");
        break;
      case "assistant_message":
        if (item.text.trim().length === 0) break;
        lines.push(heading("Assistant", at), "", item.text, "");
        break;
      case "proposed_plan":
        lines.push(heading("Plan", at), "", item.markdown, "");
        break;
      case "todo_list":
        lines.push(heading("Todo list", at), "");
        for (const step of item.steps) {
          lines.push(`- [${step.status === "completed" ? "x" : " "}] ${step.text}`);
        }
        lines.push("");
        break;
      case "command_execution":
        lines.push(
          `> Ran a command${item.exitCode === undefined ? "" : ` (exit ${item.exitCode})`}`,
          "",
          fenced(item.input, "sh"),
          "",
        );
        break;
      case "file_change": {
        const stats =
          item.additions === undefined && item.deletions === undefined
            ? ""
            : ` (+${item.additions ?? 0} −${item.deletions ?? 0})`;
        lines.push(`> Changed \`${item.fileName}\`${stats}`, "");
        break;
      }
      default:
        break;
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** `thread.json` keeps the full timeline as the server encodes it; `thread.md` is for reading. */
export async function buildThreadExportZip(
  input: ThreadExportInput,
): Promise<Uint8Array<ArrayBuffer>> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const json = {
    exportVersion: THREAD_EXPORT_VERSION,
    exportedAt: input.exportedAt,
    environmentId: input.environmentId,
    project: input.projectName,
    notes: input.notes,
    transcript: encodeTranscript(input.transcript),
  };
  zip.file("thread.json", `${JSON.stringify(json, null, 2)}\n`);
  zip.file("thread.md", threadExportMarkdown(input));
  return new Uint8Array(await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" }));
}

/** The export step that failed: loading the timeline or notes, building the ZIP, or handing it off. */
export type ThreadExportStep = "transcript" | "notes" | "archive" | "deliver";

export type ThreadExportResult<A> =
  | { readonly _tag: "Exported"; readonly value: A }
  | { readonly _tag: "Failed"; readonly step: ThreadExportStep; readonly error: unknown };

/**
 * Exports a thread in order, settling on every path: a failed read, notes that cannot be read, and
 * a ZIP or delivery that throws all come back as `Failed`, so a caller's progress UI always ends.
 */
export async function runThreadExport<A>(steps: {
  readonly environmentId: EnvironmentId;
  readonly loadTranscript: () => Promise<
    AtomCommandResult<OrchestrationV2ThreadTranscript, unknown>
  >;
  /** Null where the environment keeps no notes; otherwise the export needs them. */
  readonly readNotes: (() => Promise<AtomCommandResult<ThreadNotesSnapshot, unknown>>) | null;
  readonly projectName: () => string | null;
  readonly exportedAt: () => string;
  readonly deliver: (fileName: string, bytes: Uint8Array<ArrayBuffer>) => Promise<A>;
}): Promise<ThreadExportResult<A>> {
  const failed = (step: ThreadExportStep, error: unknown) =>
    ({ _tag: "Failed", step, error }) as const;
  const transcript = await steps.loadTranscript();
  if (transcript._tag === "Failure") {
    return failed("transcript", squashAtomCommandFailure(transcript));
  }
  let notes: ThreadNotesSnapshot | null = null;
  if (steps.readNotes !== null) {
    const read = await steps.readNotes();
    if (read._tag === "Failure") return failed("notes", squashAtomCommandFailure(read));
    notes = read.value;
  }
  const exportedAt = steps.exportedAt();
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await buildThreadExportZip({
      environmentId: steps.environmentId,
      transcript: transcript.value,
      projectName: steps.projectName(),
      notes,
      exportedAt,
    });
  } catch (error) {
    return failed("archive", error);
  }
  try {
    const value = await steps.deliver(
      threadExportFileName(transcript.value.title, exportedAt),
      bytes,
    );
    return { _tag: "Exported", value };
  } catch (error) {
    return failed("deliver", error);
  }
}
