import type {
  ProviderApprovalDetails,
  OrchestrationV2ThreadProjection,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ACCESS_HIDDEN_CHARACTER, hasAccessEscape } from "@t3tools/contracts/providerPolicy";
import type {
  ProviderApprovalAccessRequest,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderApprovalDecision,
  ProviderRequestKind,
} from "@t3tools/contracts/providerPolicy";
import type {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

import * as Atom from "effect/reactivity/Atom";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  getProjectionArrayReplacementIndex,
  replaceProjectionArrayItem,
} from "./orchestrationV2Projection.ts";
import type {
  EnvironmentThreadShell,
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "./models.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import * as DateTime from "effect/DateTime";
import type { AtomCommandResult } from "./runtime.ts";

import { mSource, msg, type M, type Msg } from "gt-i18n";

export type ApprovalResponder = (
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) => Promise<AtomCommandResult<unknown, unknown> | undefined>;

/** Feedback belongs to the displayed request, which may be a native child's tool call. */
export async function sendApprovalFeedback(
  approval: ThreadPendingApproval,
  feedback: string,
  respond: ApprovalResponder,
): Promise<boolean> {
  if (!approval.supportsFeedback || approval.responseCapability !== "live" || !feedback.trim())
    return false;
  return (await respond(approval.requestId, "decline", feedback.trim()))?._tag === "Success";
}

/** Declines every approval a redirect replaces; any one still pending would block the agent. */
export async function declinePendingApprovals(
  approvals: ReadonlyArray<ThreadPendingApproval>,
  respond: ApprovalResponder,
): Promise<boolean> {
  for (const approval of approvals) {
    // A request the provider can no longer answer has nothing to decline.
    if (approval.responseCapability !== "live") continue;
    if ((await respond(approval.requestId, "decline"))?._tag !== "Success") return false;
  }
  return true;
}

export interface ThreadPendingApproval {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly createdAt: string;
  /**
   * The run that asked, or null when a background agent or an app asked outside any run. Absent
   * when the request's card is not loaded.
   */
  readonly runId?: RunId | null;
  readonly detail?: string;
  readonly approvalDetails?: ProviderApprovalDetails;
  readonly reason?: string;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride;
  readonly appName?: string;
  /** Set when T3 Code itself asks to run a repository's push hooks; `detail` is the same in one sentence. */
  readonly pushHooks?: ProviderApprovalPushHooks;
  /** Set when CCode asks to let one call exceed its chat's access; `detail` is the same in English. */
  readonly accessRequest?: ProviderApprovalAccessRequest;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
  readonly responseCapability: "live" | "loading" | "not_resumable";
  readonly supportsFeedback?: boolean;
}

export interface ApprovalTextPart {
  readonly text: string;
  /** Set when `text` names a character a screen would not draw. */
  readonly named?: true;
}

// Control, format, separator and ignorable characters draw as nothing or as a blank box, and some
// reorder the text beside them. A line feed and a tab draw as themselves and are not in the set.
const UNDRAWN = new RegExp(ACCESS_HIDDEN_CHARACTER.source, "gu");
const UNDRAWN_NAMES: Readonly<Record<string, string>> = {
  "\r": "\\r",
  "\b": "\\b",
  "\u001B": "\\e",
};
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
// The pictographic range also holds code points reserved for emoji that do not exist yet.
const EMOJI = /^\p{Emoji}$/u;
const SKIN_TONE_BASE = /^\p{Emoji_Modifier_Base}$/u;
const JOINER = 0x200d;
const TEXT_SELECTOR = 0xfe0e;
const EMOJI_SELECTOR = 0xfe0f;
const KEYCAP = 0x20e3;

const isSkinTone = (codePoint: number) => codePoint >= 0x1f3fb && codePoint <= 0x1f3ff;
// An emoji that is not a skin tone, which only colours the emoji before it.
const isPicture = (codePoint: number) => {
  if (codePoint < 0 || isSkinTone(codePoint)) return false;
  const character = String.fromCodePoint(codePoint);
  return PICTOGRAPH.test(character) && EMOJI.test(character);
};
// A digit, # or *.
const isKeycapBase = (codePoint: number) =>
  (codePoint >= 0x30 && codePoint <= 0x39) || codePoint === 0x23 || codePoint === 0x2a;

/** The code point that ends at `end`, or -1 at the start of the text. */
function codePointBefore(text: string, end: number): number {
  if (end <= 0) return -1;
  const unit = text.charCodeAt(end - 1);
  if (unit >= 0xdc00 && unit <= 0xdfff && end >= 2) {
    const lead = text.charCodeAt(end - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) return text.codePointAt(end - 2) ?? unit;
  }
  return unit;
}

/**
 * Whether the undrawn character at `index` is part of an emoji: a joiner directly between two
 * emoji, or a presentation selector directly after an emoji or in a keycap. It reads at most two
 * code points before the character and one after it.
 */
function isInsideEmoji(text: string, index: number, codePoint: number, end = index + 1): boolean {
  if (codePoint !== JOINER && codePoint !== EMOJI_SELECTOR && codePoint !== TEXT_SELECTOR) {
    return false;
  }
  const before = codePointBefore(text, index);
  const after = text.codePointAt(end) ?? -1;
  if (codePoint !== JOINER) {
    return (
      isPicture(before) ||
      (codePoint === EMOJI_SELECTOR && isKeycapBase(before) && after === KEYCAP)
    );
  }
  if (!isPicture(after)) return false;
  if (isPicture(before)) return true;
  // The emoji before the joiner may end in its emoji selector or its skin tone.
  const base = codePointBefore(text, index - (before > 0xffff ? 2 : 1));
  if (before === EMOJI_SELECTOR) return isPicture(base);
  return isSkinTone(before) && base >= 0 && SKIN_TONE_BASE.test(String.fromCodePoint(base));
}

export interface ApprovalTextLimit {
  /** UTF-16 units of the text a card shows at most, its beginning and its end together. */
  readonly length: number;
  /** Runs of named characters, each one element in a card, shown at most in the beginning. */
  readonly namedRuns: number;
  /** UTF-16 units of the end of the text shown at most when the text is cut. */
  readonly tailLength: number;
  /** Runs of named characters shown at most in the end. */
  readonly tailNamedRuns: number;
}

// A card draws one element per run of named characters and lays the whole text out at once, so
// both are bounded: measured in Chromium, the web card at these limits renders in about 100 ms,
// and past them the time grows in step with the text. The end comes out of the same 100,000
// units (some 1,250 full lines, 50 of them the end) and adds at most a tenth to the elements.
const APPROVAL_TEXT_LIMIT: ApprovalTextLimit = {
  length: 100_000,
  namedRuns: 2_000,
  tailLength: 4_000,
  tailNamedRuns: 200,
};

export interface ApprovalTextScan {
  /** The text, or its shown beginning when it is cut. A run of named characters is one part. */
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  /** The shown end of a cut text. Empty when the text is not cut. */
  readonly tail: ReadonlyArray<ApprovalTextPart>;
  /** UTF-16 units of the text that `parts` covers. */
  readonly shownLength: number;
  /** UTF-16 units between the beginning and the end that no part covers. 0 when not cut. */
  readonly hiddenLength: number;
  /** UTF-16 units of the whole text. */
  readonly length: number;
}

const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
/** Whether `index` is between the two halves of one code point. */
const splitsCodePoint = (text: string, index: number) =>
  index > 0 &&
  index < text.length &&
  isLowSurrogate(text.charCodeAt(index)) &&
  isHighSurrogate(text.charCodeAt(index - 1));

/**
 * `shown` in parts, each character a screen would not draw replaced by its name, up to
 * `namedRuns` runs. `starts[i]` is where part `i` begins in `shown` and `stop` where the parts
 * end. One pass: the work per character does not depend on what surrounds it.
 */
function scanApprovalText(shown: string, namedRuns: number) {
  const parts: ApprovalTextPart[] = [];
  const starts: number[] = [];
  let stop = shown.length;
  let end = 0;
  let names = "";
  let namesStart = 0;
  let runs = 0;
  for (const match of shown.matchAll(UNDRAWN)) {
    const [character] = match;
    const codePoint = character.codePointAt(0) ?? 0;
    if (isInsideEmoji(shown, match.index, codePoint)) continue;
    if (match.index > end || names === "") {
      if (runs === namedRuns) {
        stop = match.index;
        break;
      }
      if (names !== "") {
        parts.push({ text: names, named: true });
        starts.push(namesStart);
      }
      if (match.index > end) {
        parts.push({ text: shown.slice(end, match.index) });
        starts.push(end);
      }
      names = "";
      namesStart = match.index;
      runs += 1;
    }
    names +=
      UNDRAWN_NAMES[character] ?? `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
    end = match.index + character.length;
  }
  if (names !== "") {
    parts.push({ text: names, named: true });
    starts.push(namesStart);
  }
  if (end < stop) {
    parts.push({ text: shown.slice(end, stop) });
    starts.push(end);
  }
  return { parts, starts, stop };
}

/**
 * Approval text in parts, each character a screen would not draw replaced by its name. Text that
 * passes `limit` is cut in the middle: `parts` is its beginning and `tail` its end, so what the
 * text ends with is always shown. Only the shown text is read, in one pass, and a cut never falls
 * inside a code point.
 */
export function approvalTextParts(
  text: string,
  limit: ApprovalTextLimit = APPROVAL_TEXT_LIMIT,
): ApprovalTextScan {
  const { length } = text;
  const tailLength = Math.max(0, Math.min(limit.tailLength, limit.length));
  let headEnd = length > limit.length ? Math.max(0, limit.length - tailLength) : length;
  if (splitsCodePoint(text, headEnd)) headEnd -= 1;
  const head = scanApprovalText(headEnd < length ? text.slice(0, headEnd) : text, limit.namedRuns);
  if (head.stop === length) {
    return { parts: head.parts, tail: [], shownLength: length, hiddenLength: 0, length };
  }

  let tailStart = Math.max(head.stop, length - tailLength);
  if (splitsCodePoint(text, tailStart)) tailStart += 1;
  const end = scanApprovalText(text.slice(tailStart), Number.POSITIVE_INFINITY);
  // Past its runs the end keeps the last of them: it starts after the run before those.
  let first = 0;
  for (let index = end.parts.length - 1, runs = 0; index >= 0; index -= 1) {
    if (!end.parts[index]?.named) continue;
    if (runs === limit.tailNamedRuns) {
      first = index + 1;
      break;
    }
    runs += 1;
  }
  const tail = first === 0 ? end.parts : end.parts.slice(first);
  tailStart += end.starts[first] ?? end.stop;

  // The end begins where the beginning stopped: nothing is hidden, so the text is not cut.
  if (tailStart === head.stop) {
    return {
      parts: [...head.parts, ...tail],
      tail: [],
      shownLength: length,
      hiddenLength: 0,
      length,
    };
  }
  return {
    parts: head.parts,
    tail,
    shownLength: head.stop,
    hiddenLength: tailStart - head.stop,
    length,
  };
}

export const PUSH_HOOKS_APPROVAL_LABEL = msg("Push hooks approval");
export const PROJECT_APPROVAL_LABEL = msg("Always allow in this project");
export const PUSH_HOOKS_APPROVAL_QUESTION = msg("Run this repository's push hooks?");

export interface ApprovalDetailRow {
  readonly label: string;
  /** Plain text ahead of the code: a configured hook's name. */
  readonly name?: string;
  /** A branch, file path or command. */
  readonly code: string;
}

export function providerApprovalRows(
  approval: ThreadPendingApproval,
  resolve: M = mSource,
): { readonly rows: ReadonlyArray<ApprovalDetailRow>; readonly missing?: string } | undefined {
  const detail = approval.approvalDetails;
  if (!detail && approval.detail && approval.detail.trim().toLowerCase() !== "ran command") {
    return undefined;
  }
  const rows: ApprovalDetailRow[] = [];
  if (detail?.operation) rows.push({ label: resolve(msg("Operation")), code: detail.operation });
  if (detail?.command) {
    rows.push({
      label: resolve(msg({ context: "noun, shell command awaiting approval" })`Command`),
      code: detail.command,
    });
  }
  if (detail?.target) rows.push({ label: resolve(msg("File target")), code: detail.target });
  if (detail?.tool) rows.push({ label: resolve(msg("Tool")), code: detail.tool });
  if (detail?.cwd) rows.push({ label: resolve(msg("Working directory")), code: detail.cwd });
  if (detail?.reason) rows.push({ label: resolve(msg("Reason")), code: detail.reason });
  if (!detail?.command && !detail?.target && !detail?.tool) {
    return {
      rows,
      missing:
        approval.requestKind === "command"
          ? resolve(msg("Command unavailable in this request."))
          : resolve(msg("Target unavailable in this request.")),
    };
  }
  return { rows };
}

export function approvalDetailNeedsExpansion(value: string): boolean {
  return value.length > 160 || value.includes("\n");
}

export function approvalDetailPreview(value: string): string {
  const firstLine = value.slice(0, 100).split("\n", 1)[0] ?? "";
  const preview = firstLine.replace(/[\uD800-\uDBFF]$/u, "");
  return `${approvalTextParts(preview)
    .parts.map((part) => part.text)
    .join("")}…`;
}

/** What a push hooks approval names: the branch, then each hook the push would run. */
export function pushHooksApprovalRows(
  pushHooks: ProviderApprovalPushHooks,
  resolve: M = mSource,
): ReadonlyArray<ApprovalDetailRow> {
  return [
    { label: resolve(msg({ context: "field label" })`Branch`), code: pushHooks.branch },
    ...pushHooks.files.map((file) => ({ label: resolve(msg("Hook file")), code: file })),
    ...pushHooks.commands.map(({ name, command }) => ({
      label: resolve(msg({ context: "a hook Git's configuration defines" })`Configured hook`),
      name,
      code: command,
    })),
  ];
}

export const APPROVAL_DETAILS_LOADING = msg("Loading permission details…");
export const ACCESS_REQUEST_LABEL = msg("One-time permission");
const ACCESS_REQUEST_NOTE = msg(
  "Allow once permits only this action with these values. The requesting chat keeps its current access.",
);
const ACCESS_REQUEST_DENIED_NOTE = msg(
  "This connection does not have the permissions this change needs, so it can only decline.",
);

const ACCESS_REQUEST_QUESTIONS: Readonly<Record<string, string>> = {
  "project-create": msg("Add a project?"),
  "project-update": msg("Change project settings?"),
  "project-delete": msg("Delete this project?"),
  "project-clone": msg("Clone a repository?"),
  "sandbox-run": msg("Run a job in a CCloud sandbox?"),
  "preferences-update": msg("Change this environment's preferences?"),
  "theme-set": msg("Change the app theme?"),
  "scheduled-task-run": msg("Run this scheduled task now?"),
  "thread-send": msg("Send a message?"),
  "thread-interrupt": msg("Stop work in a chat with broader access?"),
  "thread-change": msg("Change a chat with broader access?"),
  "pull-request-link": msg("Link pull requests to a chat with broader access?"),
  "pull-request-unlink": msg("Remove pull request links from a chat with broader access?"),
  "pull-request-unwatch": msg("Stop a chat with broader access from watching a pull request?"),
  "issue-link": msg("Link an issue to a chat with broader access?"),
  "issue-unlink": msg("Remove an issue link from a chat with broader access?"),
};

const ACCESS_REQUEST_FIELDS: Readonly<Record<string, string | Msg>> = {
  thread: msg({ context: "noun, a chat thread" })`Chat`,
  runtimeMode: msg("Access mode"),
  message: msg("Message from the agent"),
  outputSchema: msg("Output schema"),
  queuedMessage: msg("Queued message"),
  attachment: msg({ context: "noun, a file sent with a message" })`Attachment`,
  project: msg({ context: "noun, field label" })`Project`,
  workspaceRoot: msg({ context: "noun, a directory on disk" })`Folder`,
  title: msg({ context: "noun, field label" })`Title`,
  script: msg({ context: "a project script's new command" })`Script command`,
  scriptBefore: msg({ context: "a project script's command before a change" })`Current command`,
  "script.icon": msg("Icon"),
  "script.runOnWorktreeCreate": msg("Run automatically on worktree creation"),
  "script.runOnSettle": msg("Run in the thread's worktree when the thread is finished"),
  "script.stopOnSettle": msg("Stop this action when the thread is finished"),
  "script.previewUrl": msg("Preview URL"),
  "script.autoOpenPreview": msg("Open preview automatically when this action runs"),
  scriptRemoved: msg("Removed script"),
  scriptsKept: msg("Unchanged scripts"),
  scriptOrder: msg("New script order"),
  trackedFolders: msg("Extra folders"),
  "current.workspaceRoot": msg("Current folder"),
  "current.trackedFolders": msg("Current extra folders"),
  tool: msg("CCode tool"),
  task: msg("Scheduled task"),
  prompt: msg({ context: "noun, instructions for an agent" })`Prompt`,
  gateScript: msg("Check script"),
  "modelSelection.model": msg({ context: "noun, an AI model" })`Model`,
  command: msg({ context: "noun, a shell command" })`Command`,
  template: msg({ context: "noun, the kind of sandbox a job runs in" })`Template`,
  image: msg("Container image"),
  cpus: msg("CPUs"),
  memoryMiB: msg("Memory (MiB)"),
  diskMiB: msg("Disk space (MiB)"),
  runMinutes: msg("Run time (minutes)"),
  include: msg("New files to send"),
  leaveOut: msg("Files to leave out"),
  outputs: msg("Files to bring back"),
  previewPort: msg("Preview port"),
  history: msg("Compares with the main branch"),
};

const ACCESS_MODES: Readonly<Record<string, string | Msg>> = {
  "approval-required": msg({
    context: "permission mode, agent asks before acting",
  })`Supervised`,
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
  "full-access": msg("Full access"),
};

const SWITCHES: Readonly<Record<string, string>> = { true: msg("Yes"), false: msg("No") };

const CURRENT_VALUE = msg({ context: "label of a setting's value before a change" })`Current value`;

const known = <Value>(table: Readonly<Record<string, Value>>, key: string) =>
  Object.hasOwn(table, key) ? table[key] : undefined;

export const ACCESS_REQUEST_DETAILS = msg("Request details");
export const ACCESS_REVIEW_GUARD_MS = 450;
export const copyAccessValueLabel = (label: string) => msg`Copy ${{ label }}`;

export interface AccessRequestRow {
  readonly kind: "target" | "access" | "message" | "code" | "value";
  readonly label: string;
  readonly name?: string;
  readonly text: string;
  readonly raw: string;
  readonly copyHint?: string;
}

const ACCESS_IDS: Readonly<Record<string, string>> = {
  thread: msg("Chat ID"),
  project: msg("Project ID"),
  task: msg("Task ID"),
};

// Older servers flattened JSON. A second dot may belong to a key, and the string "false"
// looked just like a boolean. A plain single-key string such as type=object is still exact.
function ambiguousSchemaField(field: string, value: string) {
  if (!field.startsWith("outputSchema.")) return false;
  if (field.slice("outputSchema.".length).includes(".")) return true;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "string") return false;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length
    ) {
      return false;
    }
    return JSON.stringify(parsed) === value;
  } catch {
    return false;
  }
}

// The access formatter preserves emoji presentation (FE0F), but always escapes text presentation
// (FE0E). For a literal escape, look past the entire spelling to check its right-hand neighbour.
function accessEmoji(text: string, start: number, point: number, end = start + 1) {
  return point !== TEXT_SELECTOR && isInsideEmoji(text, start, point, end);
}

export function hasAmbiguousAccessRequest(request: ProviderApprovalAccessRequest) {
  return request.values.some(
    (entry) =>
      ambiguousSchemaField(entry.field, entry.value) ||
      (entry.originalValue === undefined && hasAccessEscape(entry.value, accessEmoji)) ||
      (entry.originalField === undefined && hasAccessEscape(entry.field, accessEmoji)) ||
      (entry.name !== undefined &&
        entry.originalName === undefined &&
        hasAccessEscape(entry.name, accessEmoji)),
  );
}

function unicodeCode(point: number) {
  return "U+" + point.toString(16).toUpperCase().padStart(4, "0");
}

// Markers are plain text for every renderer, including screen readers. Quote a literal
// opener so an agent cannot make a marker of its own look like a real control.
function accessText(text: string, resolve: M) {
  if (!text) return "⟦" + resolve(msg("Empty text")) + "⟧";
  if (!text.trim()) {
    const codes = Array.from(text, (character) => unicodeCode(character.codePointAt(0)!)).join(" ");
    return "⟦" + resolve(msg`Whitespace ${{ codes }}`) + "⟧";
  }
  return text
    .replaceAll("⟦", "⟦U+27E6⟧")
    .replace(UNDRAWN, (character, index: number, source: string) => {
      const point = character.codePointAt(0)!;
      if (accessEmoji(source, index, point)) return character;
      const code = unicodeCode(point);
      return "⟦" + resolve(msg`Hidden character ${{ code }}`) + "⟧";
    });
}

function accessRowLabel(field: string, resolve: M) {
  const label = known(ACCESS_REQUEST_FIELDS, field);
  if (label) return resolve(label);
  if (!field.startsWith("current.")) return accessText(field, resolve);
  const setting = field.slice("current.".length);
  const original = known(ACCESS_REQUEST_FIELDS, setting);
  return `${resolve(CURRENT_VALUE)}: ${original ? resolve(original) : accessText(setting, resolve)}`;
}

function accessRowKind(setting: string) {
  switch (setting) {
    case "message":
    case "queuedMessage":
    case "prompt":
      return "message";
    case "script":
    case "scriptBefore":
    case "scriptRemoved":
    case "gateScript":
    case "outputSchema":
    case "tool":
    case "command":
    case "modelSelection.model":
      return "code";
    default:
      return setting.endsWith("Id") ? "code" : "value";
  }
}

/** All values stay readable. Only identifiers and the raw equivalents of translated values fold. */
export function accessRequestView(
  approval: ThreadPendingApproval,
  { canOperate, canAllow, live }: { canOperate: boolean; canAllow: boolean; live: boolean },
  resolve: M = mSource,
) {
  const request = approval.accessRequest;
  if (!request) return undefined;
  const send = request.action === "thread-send";
  const attachments = send && request.values.some(({ field }) => field === "attachment");
  const hasMessage = send && request.values.some(({ field }) => field === "message");
  const messageOnly =
    hasMessage &&
    request.values.every(({ field }) =>
      ["thread", "runtimeMode", "message", "tool"].includes(field),
    );
  const question = attachments
    ? hasMessage
      ? msg("Send a message with attachments?")
      : msg("Send attachments?")
    : known(ACCESS_REQUEST_QUESTIONS, request.action);
  const rows: AccessRequestRow[] = [];
  const details: AccessRequestRow[] = [];
  const uncertain = hasAmbiguousAccessRequest(request);
  for (const entry of request.values) {
    const field = entry.originalField ?? entry.field;
    const name = entry.originalName ?? entry.name;
    const value = entry.originalValue ?? entry.value;
    const label = accessRowLabel(field, resolve);
    const setting = field.replace(/^current\./, "");
    const legacy = entry.originalValue === undefined && hasAccessEscape(entry.value, accessEmoji);
    const copyHint =
      value !== entry.value
        ? resolve(msg("Brackets mark hidden characters. Copy keeps the original text."))
        : legacy
          ? resolve(
              msg(
                "This server may have escaped invisible characters. Copy uses the displayed text.",
              ),
            )
          : undefined;
    const exact: AccessRequestRow = {
      label,
      ...(name === undefined ? {} : { name: accessText(name, resolve) }),
      text: accessText(value, resolve),
      raw: value,
      ...(copyHint === undefined ? {} : { copyHint }),
      kind: "code",
    };
    if (
      entry.originalField !== undefined ||
      field.startsWith("outputSchema.") ||
      field.includes("⟦")
    ) {
      details.push({
        kind: "code",
        label: resolve(msg("Field name")),
        text: accessText(field, resolve),
        raw: field,
      });
    }
    if (name !== undefined && (entry.originalName !== undefined || name !== exact.name)) {
      details.push({
        kind: "value",
        label: resolve(msg("Name")),
        text: exact.name!,
        raw: name,
      });
    }
    const id = known(ACCESS_IDS, field);
    if (id) {
      if (name?.trim()) {
        rows.push({
          label: send && field === "thread" ? resolve(msg("To chat")) : label,
          kind: "target",
          text: accessText(name, resolve),
          raw: name,
        });
        const { name: _title, ...identity } = exact;
        details.push({ ...identity, label: resolve(id) });
      } else {
        rows.push({ ...exact, label: resolve(id) });
      }
    } else if (field === "tool") {
      details.push(exact);
    } else {
      const word =
        setting === "runtimeMode"
          ? known(ACCESS_MODES, value)
          : setting.startsWith("script.")
            ? known(SWITCHES, value)
            : undefined;
      if (word) details.push(exact);
      if (send && field === "runtimeMode" && word) {
        const mode = resolve(word);
        rows.push({
          ...exact,
          kind: "access",
          text:
            value === "full-access" && hasMessage
              ? resolve(msg("The receiving chat can act on this message with full access."))
              : resolve(msg`The receiving chat has broader access (${{ mode }}).`),
        });
      } else {
        rows.push({
          ...exact,
          kind: accessRowKind(setting),
          text: word ? resolve(word) : exact.text,
        });
      }
    }
  }
  const options: ProviderApprovalOption[] = canOperate
    ? [
        {
          decision: "decline",
          label: resolve(msg({ context: "verb, response to an approval request" })`Decline`),
        },
      ]
    : [];
  if (canOperate && canAllow && !uncertain)
    options.push({ decision: "accept", label: resolve(msg("Allow once")) });
  return {
    question:
      question === undefined
        ? accessText(approval.detail?.split("\n", 1)[0] || request.action, resolve)
        : resolve(question),
    rows,
    details,
    disabled: !canOperate || !live || approval.responseCapability !== "live",
    context: [
      approval.appName && accessText(approval.appName, resolve),
      approval.reason && accessText(approval.reason, resolve),
      approval.fullAccessOverride &&
        fullAccessOverrideExplanation(approval.fullAccessOverride, resolve),
    ].filter((line): line is string => Boolean(line)),
    note: resolve(
      !canOperate
        ? msg("This connection cannot respond to approvals.")
        : approval.responseCapability !== "live"
          ? msg(
              "The provider process for this request is no longer available. Interrupt or restart the run to continue.",
            )
          : !live
            ? msg("Wait for this chat to finish syncing before responding.")
            : !canAllow
              ? ACCESS_REQUEST_DENIED_NOTE
              : uncertain
                ? msg("This server cannot show the exact text, so you can only decline.")
                : messageOnly
                  ? msg("Allow once sends this exact message. Neither chat's access changes.")
                  : ACCESS_REQUEST_NOTE,
    ),
    reviewLabel: resolve(messageOnly ? msg("Review full message") : msg("Review full request")),
    options,
  };
}

export type AccessRequestView = NonNullable<ReturnType<typeof accessRequestView>>;

function accessPreview(text: string, limit: number) {
  const head = text
    .slice(0, splitsCodePoint(text, limit) ? limit - 1 : limit)
    .split("\n", 3)
    .join("\n");
  if (head === text) return text;
  return `${head.trimEnd()}…`;
}

/** A preview can be declined, but only the complete presentation can offer approval. */
export function accessRequestLayout(
  view: AccessRequestView,
  space: "compact" | "inline" | "reader",
) {
  const full = { rows: view.rows, options: view.options, reviewLabel: null };
  if (space === "reader") return full;
  const roomy = space === "inline";
  const cost = (text: string) => text.length + (text.match(/\n/g)?.length ?? 0) * (roomy ? 60 : 30);
  const size = view.rows.reduce(
    (total, row) => total + cost(row.label) + cost(row.name ?? "") + cost(row.text),
    cost(view.context.join("\n")),
  );
  if (view.rows.length <= (roomy ? 6 : 3) && size <= (roomy ? 1200 : 260)) return full;
  return {
    rows: view.rows.slice(0, 3).map((row) => ({
      ...row,
      label: accessPreview(row.label, 64),
      ...(row.name === undefined ? {} : { name: accessPreview(row.name, 64) }),
      text:
        row.kind === "access"
          ? row.text
          : accessPreview(row.text, row.kind === "message" ? (roomy ? 280 : 116) : 96),
    })),
    options: view.options.filter(({ decision }) => decision === "decline"),
    reviewLabel: view.reviewLabel,
  };
}

export const FULL_ACCESS_OVERRIDE_QUESTION = msg("Why am I being asked this?");

export function fullAccessOverrideExplanation(
  override: ProviderApprovalFullAccessOverride,
  resolve: M = mSource,
): string {
  return override === "ask_rule"
    ? resolve(
        msg(
          "Full access skips approvals, but an ask rule in the agent's own settings matches this action, so it still asks. Remove or narrow that rule to stop these prompts.",
        ),
      )
    : resolve(
        msg(
          "Full access skips approvals, but the agent still stops for a few safety checks of its own that no setting can skip, such as a delete whose path it can't verify. CCode can't turn these off, so check the request and approve it if it's what you expect.",
        ),
      );
}

export interface ThreadUserInputQuestion extends Omit<
  OrchestrationV2UserInputQuestion,
  "multiSelect"
> {
  readonly multiSelect: boolean;
}

export interface ThreadPendingUserInput {
  readonly requestId: RuntimeRequestId;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<ThreadUserInputQuestion>;
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"]["type"];
  readonly responseMode?: "message";
  readonly dismissible: boolean;
  readonly decisionCard?: Extract<
    OrchestrationV2ThreadProjection["turnItems"][number],
    { readonly type: "user_input_request" }
  >["decisionCard"];
}

/** A message-mode request, such as a decision card, leaves the run working: it is not a wait. */
function userInputBlocksRun(request: Pick<ThreadPendingUserInput, "responseMode">): boolean {
  return request.responseMode !== "message";
}

/** What a working run waits on the user for. */
export type TranscriptWaitKind = "approval" | "input";

export interface TranscriptWait {
  readonly kind: TranscriptWaitKind;
  readonly requestId: string;
}

export interface TranscriptHolds {
  /** Secret cards their agents still wait on. They have no runtime request. */
  readonly secretCards: ReadonlyArray<{ readonly id: string; readonly runId: RunId }>;
  /** The command items a pending approval holds, whichever request the transcript announces. */
  readonly heldCommandIds: ReadonlyArray<string>;
}

export const NO_TRANSCRIPT_HOLDS: TranscriptHolds = {
  secretCards: [],
  heldCommandIds: [],
};

/**
 * What waiting cards say about other rows. An approval carries the native id of the command it
 * holds. When it has only the request's own id, as Muse's and Pi's always do, the command's text
 * has to name it, and text that fits two running commands names neither. ACP also repeats one id
 * on both, but that one is the tool call's, which its weak ref tells apart.
 */
export function deriveTranscriptHolds(
  projection: Pick<ThreadStructure, "runtimeRequests" | "turnItems">,
): TranscriptHolds {
  const secretCards = projection.turnItems.flatMap((item) =>
    item.type === "secret_request" && item.status === "waiting" && item.runId !== null
      ? [{ id: item.id, runId: item.runId }]
      : [],
  );
  const pendingCommands = new Map(
    projection.runtimeRequests.flatMap((request) =>
      request.status === "pending" && request.kind === "command"
        ? [[request.id, request.nativeRequestRef?.nativeId] as const]
        : [],
    ),
  );
  const heldCommandIds: string[] = [];
  if (pendingCommands.size > 0) {
    const commands = projection.turnItems.flatMap((item) =>
      item.type === "command_execution" &&
      (item.status === "pending" || item.status === "running" || item.status === "waiting")
        ? [item]
        : [],
    );
    for (const card of projection.turnItems) {
      if (card.type !== "approval_request" || !pendingCommands.has(card.requestId)) continue;
      const nativeId = card.nativeItemRef?.nativeId;
      const own = commands.find(
        (command) =>
          nativeId != null &&
          command.nativeItemRef?.nativeId === nativeId &&
          (card.runId === null || command.runId === card.runId),
      );
      const onlyOwnId =
        card.nativeItemRef?.strength !== "weak" && nativeId === pendingCommands.get(card.requestId);
      const prompt = onlyOwnId ? card.prompt?.trim() : undefined;
      const named =
        own === undefined && prompt
          ? commands.filter(
              (command) => command.runId === card.runId && command.input.trim() === prompt,
            )
          : [];
      const held = own ?? (named.length === 1 ? named[0] : undefined);
      if (held && !heldCommandIds.includes(held.id)) heldCommandIds.push(held.id);
    }
  }
  return secretCards.length === 0 && heldCommandIds.length === 0
    ? NO_TRANSCRIPT_HOLDS
    : { secretCards, heldCommandIds };
}

/**
 * The wait the transcript shows in place of the working timer. The inbox counts every open
 * request; this counts only one that stops `runId`: an approval that run asked for, a question
 * the agent waits on, or a secret card that run waits on. A link card never counts: its agent
 * asked without waiting. Nor does an approval whose card is not loaded, since its run is unknown.
 */
export function deriveTranscriptWait(input: {
  readonly requests: PendingThreadRequests | null | undefined;
  /** The run the transcript shows working. Null when the work has no run. */
  readonly runId: RunId | null | undefined;
  readonly secretCards: TranscriptHolds["secretCards"];
}): TranscriptWait | null {
  const approval = input.requests?.approvals.find(
    (request) => request.runId != null && (input.runId == null || request.runId === input.runId),
  );
  if (approval) return { kind: "approval", requestId: approval.requestId };
  const question = input.requests?.userInputs.find(userInputBlocksRun);
  if (question) return { kind: "input", requestId: question.requestId };
  const card = input.secretCards.find(({ runId }) => runId === input.runId);
  return card ? { kind: "input", requestId: card.id } : null;
}

export function questionAnswerModel(
  request: ThreadPendingUserInput,
  saved: ModelSelection | undefined,
  pick: ModelSelection | undefined,
) {
  return request.responseCapability === "message" &&
    saved &&
    pick &&
    pick.instanceId !== saved.instanceId
    ? { modelSelection: pick }
    : {};
}

export interface PendingThreadRequests {
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
}

export function seedUserInputDraftAnswers<Draft extends { readonly customAnswer?: string }>(
  questions: ReadonlyArray<
    Pick<OrchestrationV2UserInputQuestion, "id" | "allowCustomAnswer" | "initialAnswer">
  >,
  drafts: Record<string, Draft>,
): Record<string, Draft | { customAnswer: string }> {
  // Entries, not assignment, so an id such as `__proto__` becomes an own draft.
  const seeds = questions.flatMap((question) =>
    question.initialAnswer === undefined ||
    question.allowCustomAnswer === false ||
    Object.hasOwn(drafts, question.id)
      ? []
      : [[question.id, { customAnswer: question.initialAnswer }] as const],
  );
  return seeds.length === 0 ? drafts : { ...drafts, ...Object.fromEntries(seeds) };
}

/** Keys a user-input draft by thread so a thread's resolved requests can be pruned together. */
export function userInputDraftKey(
  environmentId: string,
  threadId: string | null,
  requestId: string | undefined,
): string {
  return JSON.stringify([environmentId, threadId, requestId]);
}

/**
 * Drops the thread's drafts for requests outside `pendingRequestIds`, leaving
 * other threads alone. Returns the input itself when nothing is dropped.
 */
export function pruneResolvedUserInputDrafts<T>(
  draftsByRequestKey: Record<string, T>,
  environmentId: string,
  threadId: string,
  pendingRequestIds: ReadonlyArray<string>,
): Record<string, T> {
  const threadPrefix = JSON.stringify([environmentId, threadId]).slice(0, -1);
  const pendingKeys = new Set(
    pendingRequestIds.map((requestId) => userInputDraftKey(environmentId, threadId, requestId)),
  );
  const retained = Object.entries(draftsByRequestKey).filter(
    ([key]) => !key.startsWith(threadPrefix) || pendingKeys.has(key),
  );
  return retained.length === Object.keys(draftsByRequestKey).length
    ? draftsByRequestKey
    : Object.fromEntries(retained);
}

/** Custom answers typed for `unansweredRequestIds`, which closed unsent. */
export function unsentCustomAnswers(
  draftsByRequestKey: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  environmentId: string,
  threadId: string,
  unansweredRequestIds: ReadonlyArray<string>,
): string[] {
  return unansweredRequestIds.flatMap((requestId) =>
    Object.values(draftsByRequestKey[userInputDraftKey(environmentId, threadId, requestId)] ?? {})
      .map((draft) => draft.customAnswer?.trim() ?? "")
      .filter((answer) => answer.length > 0),
  );
}

/** Typed answer text an option selection replaced, which belongs in the thread's draft; "" when none. */
export function displacedCustomAnswer(
  before: PendingUserInputDraftAnswer | undefined,
  after: PendingUserInputDraftAnswer,
): string {
  const text = before?.customAnswer?.trim() ?? "";
  return text.length > 0 && after.customAnswer !== before?.customAnswer ? text : "";
}

/** The composer text with unsent answers after it, each in its own paragraph. */
export function appendUnsentAnswers(draftText: string, answers: ReadonlyArray<string>): string {
  const text = draftText.trimEnd();
  return [...(text ? [text] : []), ...answers].join("\n\n");
}

/**
 * Question attachment drafts are keyed `<thread prefix><encoded [requestId, questionId]>`.
 * Returns the keys under `threadPrefix` whose request is outside `pendingRequestIds`.
 */
export function resolvedQuestionDraftKeys(
  keys: Iterable<string>,
  threadPrefix: string,
  pendingRequestIds: ReadonlyArray<string>,
): string[] {
  // encodeURIComponent is per character, so an encoded JSON prefix prefixes the encoded key.
  const pendingPrefixes = pendingRequestIds.map(
    (requestId) =>
      `${threadPrefix}${encodeURIComponent(`${JSON.stringify([requestId]).slice(0, -1)},`)}`,
  );
  const resolved: string[] = [];
  for (const key of keys) {
    if (key.startsWith(threadPrefix) && !pendingPrefixes.some((prefix) => key.startsWith(prefix)))
      resolved.push(key);
  }
  return resolved;
}

export interface ThreadRequestsResolved {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Every request the thread still waits on; drafts for any other request are stale. */
  readonly pendingRequestIds: ReadonlyArray<RuntimeRequestId>;
  /** Requests that closed without an answer (stopped, expired or dismissed), so typed drafts were never sent. */
  readonly unansweredRequestIds: ReadonlyArray<RuntimeRequestId>;
}

const threadRequestsResolvedListeners = new Set<(event: ThreadRequestsResolved) => void>();

/**
 * Clients register draft pruners once at module level. Thread state announces
 * when its synchronized projection first lands and whenever a request leaves
 * pending, wherever the resolution came from (another device, interrupt, turn end).
 */
export function onThreadRequestsResolved(
  listener: (event: ThreadRequestsResolved) => void,
): () => void {
  threadRequestsResolvedListeners.add(listener);
  return () => threadRequestsResolvedListeners.delete(listener);
}

function notifyThreadRequestsResolved(event: ThreadRequestsResolved): void {
  for (const listener of threadRequestsResolvedListeners) {
    try {
      listener(event);
    } catch (error) {
      // A failing pruner must neither stop the others nor break thread sync.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

/**
 * Tracks one thread's announced pending requests. Feed it the runtime requests
 * of each authoritative projection; it notifies on the first one and whenever an
 * announced request is no longer pending. New requests alone stay quiet.
 */
export function makeThreadRequestsResolvedAnnouncer(
  environmentId: EnvironmentId,
  threadId: ThreadId,
) {
  let announced: ReadonlySet<RuntimeRequestId> | null = null;
  let lastRuntimeRequests: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "id" | "status" | "answers">
  > | null = null;
  return (
    runtimeRequests: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "id" | "status" | "answers">
    >,
  ) => {
    if (announced !== null && runtimeRequests === lastRuntimeRequests) return;
    lastRuntimeRequests = runtimeRequests;
    const pendingRequestIds = runtimeRequests.flatMap((request) =>
      request.status === "pending" ? [request.id] : [],
    );
    const pending = new Set(pendingRequestIds);
    const resolvedSome = announced === null || [...announced].some((id) => !pending.has(id));
    announced = pending;
    if (!resolvedSome) return;
    const unansweredRequestIds = runtimeRequests.flatMap((request) =>
      request.status !== "pending" && request.answers === undefined ? [request.id] : [],
    );
    notifyThreadRequestsResolved({
      environmentId,
      threadId,
      pendingRequestIds,
      unansweredRequestIds,
    });
  };
}

export function derivePendingThreadRequests(
  projection: Pick<ThreadStructure, "runtimeRequests" | "turnItems">,
): PendingThreadRequests {
  const approvals: ThreadPendingApproval[] = [];
  const userInputs: ThreadPendingUserInput[] = [];

  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    const responseCapability = request.responseCapability.type;
    if (request.kind === "user_input") {
      const item = projection.turnItems.findLast(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      if (item === undefined || item.type !== "user_input_request") continue;
      userInputs.push({
        requestId: request.id,
        createdAt: DateTime.formatIso(request.createdAt),
        questions: item.questions.map((question) => ({
          ...question,
          multiSelect: question.multiSelect ?? false,
        })),
        responseCapability,
        dismissible: item.responseMode === "message" || responseCapability === "message",
        ...(item.decisionCard === undefined ? {} : { decisionCard: item.decisionCard }),
        ...(item.responseMode === "message" || responseCapability === "message"
          ? { responseMode: "message" as const }
          : {}),
      });
      continue;
    }

    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") continue;
    const item = projection.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
    );
    // Claude can announce a live MCP request before the turn item identifies its choices.
    const loading = request.kind === "mcp-elicitation" && !item && responseCapability === "live";
    approvals.push({
      requestId: request.id,
      requestKind: request.kind,
      createdAt: DateTime.formatIso(request.createdAt),
      ...(item === undefined ? {} : { runId: item.runId }),
      ...(item?.type === "approval_request" && item.prompt ? { detail: item.prompt } : {}),
      ...(item?.type === "approval_request" && item.approvalDetails
        ? { approvalDetails: item.approvalDetails }
        : {}),
      ...(item?.type === "approval_request" && item.reason ? { reason: item.reason } : {}),
      ...(item?.type === "approval_request" && item.fullAccessOverride
        ? { fullAccessOverride: item.fullAccessOverride }
        : {}),
      ...(item?.type === "approval_request" && item.appName ? { appName: item.appName } : {}),
      ...(item?.type === "approval_request" && item.pushHooks ? { pushHooks: item.pushHooks } : {}),
      ...(item?.type === "approval_request" && item.accessRequest
        ? { accessRequest: item.accessRequest }
        : {}),
      ...(item?.type === "approval_request" && item.options !== undefined
        ? { options: item.options }
        : {}),
      responseCapability: loading
        ? "loading"
        : responseCapability === "live"
          ? "live"
          : "not_resumable",
      ...(loading ? { options: [] } : {}),
      ...(!loading &&
      request.responseCapability.type === "live" &&
      request.responseCapability.supportsFeedback
        ? { supportsFeedback: true }
        : {}),
    });
  }

  return { approvals, userInputs };
}

export function createQuestionHistoryProjector<
  Row extends ThreadStructureVisibleTurnItem =
    OrchestrationV2ThreadProjection["visibleTurnItems"][number],
>() {
  type Rows = ReadonlyArray<Row>;
  type Requests = OrchestrationV2ThreadProjection["runtimeRequests"];
  let previousRows: Rows | undefined;
  let previousRequests: Requests | undefined;
  let previousResult: Rows | undefined;
  let byId = new Map<RuntimeRequestId, Requests[number]>();
  const cache = new WeakMap<Row, { request: Requests[number]; row: Row }>();
  const projectRow = (row: Row): Row => {
    const item = row.item;
    if (item.type !== "user_input_request" || item.questionAnswer) return row;
    const request = byId.get(item.requestId);
    if (request?.status !== "resolved" || request.answers === undefined) return row;
    const cached = cache.get(row);
    const next: Row =
      cached?.request === request
        ? cached.row
        : {
            ...row,
            item: {
              ...item,
              questionAnswer: {
                requestId: request.id,
                answers: request.answers,
                attachmentsByQuestionId: {},
                questionTextById: Object.fromEntries(
                  item.questions.map((question) => [question.id, question.question]),
                ),
              },
            },
          };
    cache.set(row, { request, row: next });
    return next;
  };
  const projectRows = (rows: Rows): Rows => {
    let result: Row[] | undefined;
    for (const [index, row] of rows.entries()) {
      const next = projectRow(row);
      if (next !== row) result ??= rows.slice(0, index);
      result?.push(next);
    }
    return result ?? rows;
  };
  return (projection: {
    readonly visibleTurnItems: Rows;
    readonly runtimeRequests: Requests;
  }): Rows => {
    const { visibleTurnItems: rows, runtimeRequests: requests } = projection;
    const sameRequests = requests === previousRequests;
    if (rows === previousRows && sameRequests && previousResult) return previousResult;
    if (!sameRequests) byId = new Map(requests.map((request) => [request.id, request]));
    // Re-project only the replaced row and pass the hint on, so streaming past an answered
    // question does not rescan the timeline downstream.
    const replacedIndex =
      sameRequests && previousRows !== undefined && previousResult !== undefined
        ? getProjectionArrayReplacementIndex(previousRows, rows)
        : undefined;
    if (replacedIndex !== undefined) {
      const row = rows[replacedIndex]!;
      const nextRow = projectRow(row);
      const result =
        nextRow === previousResult![replacedIndex]
          ? previousResult!
          : previousResult === previousRows && nextRow === row
            ? rows
            : replaceProjectionArrayItem(previousResult!, replacedIndex, nextRow);
      previousRows = rows;
      previousRequests = requests;
      previousResult = result;
      return result;
    }
    previousRows = rows;
    previousRequests = requests;
    previousResult = projectRows(rows);
    return previousResult;
  };
}

export interface ChildThreadApproval {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly approval: ThreadPendingApproval;
}

export function createChildThreadApprovalsAtom(input: {
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  const family = Atom.family((key: string) => {
    let previous: ReadonlyArray<ChildThreadApproval> = [];
    return Atom.make((get) => {
      const next = get(input.childThreadInputsAtom(parseThreadKey(key))).flatMap((child) => {
        if (!child.hasPendingApprovals) return [];
        const thread = { environmentId: child.environmentId, threadId: child.id };
        // Only children asking for approval need a detail subscription.
        return (get(input.pendingRequestsAtom(thread))?.approvals ?? []).map((approval) => ({
          thread,
          title: child.title,
          approval,
        }));
      });
      if (
        next.length === previous.length &&
        next.every((entry, index) => {
          const old = previous[index]!;
          return (
            old.approval === entry.approval &&
            old.title === entry.title &&
            threadKey(old.thread) === threadKey(entry.thread)
          );
        })
      )
        return previous;
      previous = next;
      return next;
    });
  });
  const empty = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);
  return (ref: ScopedThreadRef | null) => (ref === null ? empty : family(threadKey(ref)));
}
