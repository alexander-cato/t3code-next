import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestratorThreadId,
  type ProjectTask,
  type ProjectTaskCursor,
  type ProjectTasksInput,
  type ProjectTaskGroup,
  projectTaskGroup,
  type ProjectTaskState,
  type WorkOverview,
  type WorkOverviewInput,
} from "@t3tools/contracts/orchestrators";
import {
  isWellKnownTaskStageKey,
  type TaskStage,
  type WellKnownTaskStageKey,
} from "@t3tools/contracts/taskStage";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { isListedThreadLineage, linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import { effectiveSnoozed } from "./state/threadSettled.ts";
import { isWebUrl } from "@t3tools/shared/url";
import { isThreadWorking } from "./state/threadInbox.ts";
import { threadPullRequestKeysEqual } from "./threadPullRequests.ts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural, type M } from "gt-i18n";

import {
  assignmentChat,
  orchestratorEvidenceLabel,
  orchestratorHubChats,
  type OrchestratorRequestRow,
  type OrchestratorArrangement,
  type OrchestratorWorkItem,
  projectWorkPage,
  sliceWorkPage,
  ownThreadPullRequests,
  type ProjectStanding,
  projectStandingKey,
  projectTaskCauseLabel,
  projectTaskReasonLabel,
  projectTaskStateLabel,
  projectWorkStateLabel,
  type ProjectWorkRow,
  taskStageName,
} from "./orchestratorPresentation.ts";
import { formatCompactRelativeTime, formatRelativeTimeLabel } from "./relativeTime.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import type { ThreadPendingApproval, ThreadPendingUserInput } from "./state/threadRequests.ts";

interface WorkPromptSource {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly request: OrchestratorRequestRow;
  /** The listed chat that needs the user: the request's own, or the one it rolls up to. */
  readonly chat: EnvironmentThreadShell;
  /** The tasks it is about. A decision names them in its links; any other request is its own chat's. */
  readonly tasks: ReadonlyArray<EnvironmentThreadShell>;
}

/** One thing only the user can settle. `open` has no inline answer, so it opens the request. */
export type WorkPrompt = WorkPromptSource &
  (
    | { readonly kind: "question"; readonly question: ThreadPendingUserInput }
    | { readonly kind: "approval"; readonly approval: ThreadPendingApproval }
    | { readonly kind: "open" }
  );

const pageUrl = (url: string) => url.replace(/[?#].*$/, "").replace(/\/+$/, "");

/** Only links the decision carries relate it to a task. Nothing is read from its wording. */
function eligible(chat: EnvironmentThreadShell, environmentId: EnvironmentId) {
  return (
    chat.environmentId === environmentId &&
    chat.deletedAt === null &&
    chat.archivedAt === null &&
    !(chat.linkOrigin && linkOriginIsFenced(chat.linkOrigin)) &&
    !effectiveSnoozed(chat, { now: DateTime.formatIso(DateTime.nowUnsafe()) })
  );
}

function linkedTasks(
  links: ReadonlyArray<{ readonly url: string }>,
  environmentId: EnvironmentId,
  chats: ReadonlyArray<EnvironmentThreadShell>,
  shell: (threadId: ThreadId) => EnvironmentThreadShell | null,
) {
  const found = new Map<ThreadId, EnvironmentThreadShell>();
  for (const { url } of links) {
    const thread = parseThreadLinkHref(url);
    if (thread) {
      const chat =
        thread.environmentId === null || thread.environmentId === environmentId
          ? shell(thread.threadId)
          : null;
      if (
        chat &&
        eligible(chat, environmentId) &&
        isListedThreadLineage(chat.lineage) &&
        !isOrchestratorThreadId(chat.id)
      )
        found.set(chat.id, chat);
      continue;
    }
    const target = pageUrl(url);
    for (const chat of chats) {
      if (
        ownThreadPullRequests(chat).some((link) => {
          const own = pageUrl(link.url);
          return target === own || target.startsWith(`${own}/`);
        })
      )
        found.set(chat.id, chat);
    }
  }
  return [...found.values()];
}

export function createProjectPromptsAtom(input: {
  readonly arrangementAtom: Atom.Atom<OrchestratorArrangement>;
  readonly workAtom: (
    ref: ScopedThreadRef,
    canWrite: boolean,
  ) => Atom.Atom<ReadonlyArray<OrchestratorWorkItem>>;
  readonly projectStandingsAtom: Atom.Atom<ReadonlyMap<string, ProjectStanding>>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly requestRowsAtom: (
    chat: EnvironmentThreadShell,
  ) => Atom.Atom<ReadonlyArray<OrchestratorRequestRow>>;
}) {
  const family = Atom.family((key: string) => {
    const [environmentId, projectId, canWriteSourceControl] = JSON.parse(key) as [
      EnvironmentId,
      ProjectId | null,
      boolean,
    ];
    return Atom.make((get): ReadonlyArray<WorkPrompt> => {
      const host =
        !projectId && get(input.arrangementAtom).globalByEnvironmentId.get(environmentId);
      const global = host ? get(input.workAtom(host, canWriteSourceControl)) : [];
      const standing = projectId
        ? get(input.projectStandingsAtom).get(projectStandingKey({ environmentId, projectId }))
        : undefined;
      const asking = standing
        ? orchestratorHubChats(standing, standing.leadRequest ?? null, canWriteSourceControl)[
            "needs-you"
          ]
        : global.filter((item) => item.section === "inbox").map(({ chat }) => chat);
      const chats = (
        standing ? Object.values(standing.chats).flat() : global.map(({ chat }) => chat)
      ).filter((chat) => eligible(chat, environmentId));
      const shell = (threadId: ThreadId) =>
        get(input.quietThreadShellAtom({ environmentId, threadId }));
      const prompts = new Map<string, WorkPrompt>();
      for (const chat of asking) {
        if (!eligible(chat, environmentId)) continue;
        for (const request of get(input.requestRowsAtom(chat))) {
          if (!eligible(request.source, environmentId)) continue;
          const ref = {
            environmentId: request.source.environmentId,
            threadId: request.source.id,
          };
          const key = (kind: WorkPrompt["kind"], id: string) =>
            JSON.stringify([ref.environmentId, ref.threadId, kind, id]);
          const own = [chat];
          for (const approval of request.approvals) {
            const id = key("approval", approval.requestId);
            prompts.set(id, {
              key: id,
              kind: "approval",
              ref,
              chat,
              request,
              tasks: own,
              approval,
            });
          }
          for (const question of request.questions) {
            const id = key("question", question.requestId);
            const linked = linkedTasks(
              question.decisionCard?.links ?? [],
              environmentId,
              chats,
              shell,
            );
            const tasks = linked.length ? linked : own;
            prompts.set(id, { key: id, kind: "question", ref, chat, request, tasks, question });
          }
          if (request.requestCount > request.approvals.length + request.questions.length) {
            const id = key("open", request.status.phase);
            prompts.set(id, { key: id, kind: "open", ref, chat, request, tasks: own });
          }
        }
      }
      return [...prompts.values()];
    }).pipe(Atom.setIdleTTL(0));
  });
  return (
    project: { readonly environmentId: EnvironmentId; readonly projectId?: ProjectId },
    canWriteSourceControl: boolean,
  ) => family(JSON.stringify([project.environmentId, project.projectId, canWriteSourceControl]));
}

const askedAt = (prompt: WorkPrompt) =>
  prompt.kind === "question"
    ? prompt.question.createdAt
    : prompt.kind === "approval"
      ? prompt.approval.createdAt
      : // Without its details there is no time, and it must not displace a question being answered.
        "~";

function promptMatches(prompt: WorkPrompt, term: string) {
  const texts: (string | null | undefined)[] = [
    prompt.request.source.title,
    ...prompt.tasks.map((task) => task.title),
  ];
  if (prompt.kind === "question") {
    for (const { header, question, options } of prompt.question.questions)
      texts.push(header, question, ...options.map(({ label }) => label));
    for (const link of prompt.question.decisionCard?.links ?? []) texts.push(link.label, link.url);
  } else if (prompt.kind === "approval") {
    texts.push(prompt.approval.reason, prompt.approval.detail, prompt.approval.appName);
  } else {
    texts.push(prompt.request.detail);
  }
  return texts.some((text) => text?.toLowerCase().includes(term));
}

export interface WorkAnswer {
  readonly key: string;
  readonly tasks: ReadonlyArray<ProjectWorkRow>;
  /** Empty while a task that needs the user has no request the client can show yet. */
  readonly prompts: ReadonlyArray<WorkPrompt>;
}

const promptTask = (
  chat: EnvironmentThreadShell,
  rows: ReadonlyMap<ThreadId, ProjectWorkRow>,
): ProjectWorkRow =>
  rows.get(chat.id) ?? {
    threadId: chat.id,
    projectId: chat.projectId,
    ownerThreadId: chat.id,
    title: chat.title,
    updatedAt: chat.updatedAt,
    state: "needs-you",
    ...(chat.stage ? { stage: chat.stage } : {}),
  };

const WAITING_ORDER = [
  "ready",
  "review",
  "merge",
  "release",
  "install",
  "approval",
  "external",
  "dependencies",
  "queued",
  "snoozed",
] as const;

const waitingKey = ({ state, reason, chatOnly }: ProjectWorkRow) =>
  state === "queued" || state === "snoozed"
    ? (reason ?? state)
    : chatOnly
      ? chatOnly
      : reason === undefined || reason === "turn-ended"
        ? state === "ready"
          ? state
          : "none"
        : reason;

function waitingLabel(key: string, row: ProjectWorkRow, m: M) {
  switch (key) {
    case "none":
      return m(msg("No reason recorded"));
    case "external":
      return m(msg("Outside dependency"));
    case "dependencies":
      return m(msg("Another task"));
    default:
      return row.reason === key
        ? projectTaskReasonLabel(row.reason, m)
        : projectWorkStateLabel(row, m);
  }
}

/**
 * The Work view's groups. A task appears once: above with the question about it, or else by state.
 * `filter` asks for one state, where a task stays in its own group whatever is asked about it.
 */
function projectWorkSections(
  rows: ReadonlyArray<ProjectWorkRow>,
  prompts: ReadonlyArray<WorkPrompt>,
  filter: ProjectTaskState | "all",
  query: string,
  m: M,
) {
  const byId = new Map(rows.map((row) => [row.threadId, row] as const));
  const term = query.trim().toLowerCase();
  const answers = new Map<string, { tasks: ProjectWorkRow[]; prompts: WorkPrompt[] }>();
  const asked = new Set<ThreadId>();
  const seenRequests = new Set<string>();
  if (filter === "all" || filter === "needs-you") {
    for (const prompt of [...prompts].sort((a, b) => askedAt(a).localeCompare(askedAt(b)))) {
      if (
        term &&
        !promptMatches(prompt, term) &&
        ![prompt.chat, ...prompt.tasks].some(({ id }) => byId.has(id))
      )
        continue;
      if (seenRequests.has(prompt.key)) continue;
      seenRequests.add(prompt.key);
      const tasks = [...prompt.tasks];
      if (
        !tasks.length ||
        (!isOrchestratorThreadId(prompt.chat.id) &&
          !tasks.some((task) => task.id === prompt.chat.id))
      )
        tasks.unshift(prompt.chat);
      // Requests that share a task share a block, so the task has one row.
      const ids = new Set(tasks.map((task) => task.id));
      const shared = [...answers].filter(([, { tasks }]) =>
        tasks.some(({ threadId }) => ids.has(threadId)),
      );
      const [key, block] = shared[0] ?? [prompt.key, { tasks: [], prompts: [] }];
      for (const [other, { tasks, prompts: earlier }] of shared.slice(1)) {
        block.tasks.push(...tasks);
        block.prompts.push(...earlier);
        answers.delete(other);
      }
      for (const task of tasks) {
        if (!asked.has(task.id)) block.tasks.push(promptTask(task, byId));
        asked.add(task.id);
      }
      block.prompts.push(prompt);
      answers.set(key, block);
    }
  }
  const blocked: ProjectWorkRow[] = [];
  const working: ProjectWorkRow[] = [];
  const finished: ProjectWorkRow[] = [];
  const waiting = new Map<string, { label: string; rows: ProjectWorkRow[] }>();
  for (const row of byId.values()) {
    if (asked.has(row.threadId)) continue;
    switch (row.state) {
      case "needs-you":
        if (
          !isOrchestratorThreadId(row.threadId) ||
          ![...answers.values()].some((answer) =>
            answer.prompts.some(({ chat }) => chat.id === row.threadId),
          )
        )
          answers.set(JSON.stringify(["task", row.threadId]), { tasks: [row], prompts: [] });
        break;
      case "blocked":
        blocked.push(row);
        break;
      case "working":
        working.push(row);
        break;
      case "complete":
      case "stopped":
      case "archived":
        finished.push(row);
        break;
      default: {
        const key = waitingKey(row);
        const group = waiting.get(key);
        if (group) group.rows.push(row);
        else waiting.set(key, { label: waitingLabel(key, row, m), rows: [row] });
      }
    }
  }
  const order = (key: string) => {
    const index = (WAITING_ORDER as ReadonlyArray<string>).indexOf(key);
    return key === "none" ? WAITING_ORDER.length + 1 : index < 0 ? WAITING_ORDER.length : index;
  };
  const blocks = [...answers].map(([key, block]): WorkAnswer => ({ key, ...block }));
  return {
    answers: blocks,
    answerCount: blocks.reduce((sum, { prompts }) => sum + Math.max(1, prompts.length), 0),
    blocked,
    working,
    waiting: [...waiting]
      .map(([key, group]) => ({ key, ...group }))
      .sort((a, b) => order(a.key) - order(b.key) || a.label.localeCompare(b.label)),
    waitingCount: [...waiting.values()].reduce((sum, group) => sum + group.rows.length, 0),
    finished,
  };
}

/** A period or exclamation mark inside a word, as in "v1.2", does not end a sentence. */
const endsSentence = (text: string, index: number) =>
  "?？。！\n".includes(text[index]!) || (".!".includes(text[index]!) && !text[index + 1]?.trim());

/** The asking sentence stands out; the rest is background. One without a question mark is all ask. */
export function questionEmphasis(text: string) {
  const mark = Math.max(text.lastIndexOf("?"), text.lastIndexOf("？"));
  if (mark < 0) return { before: "", ask: text, after: "" };
  const end = mark + 1;
  let start = mark;
  while (start > 0 && !endsSentence(text, start - 1)) start--;
  while (start < mark && !text[start]!.trim()) start++;
  return { before: text.slice(0, start), ask: text.slice(start, end), after: text.slice(end) };
}

export type TaskStageMark = "none" | "start" | 1 | 2 | 3 | "full" | "done";

const STAGE_MARK = {
  queued: "start",
  planning: 1,
  building: 2,
  testing: 3,
  review: "full",
  done: "done",
  released: "done",
} as const satisfies Record<WellKnownTaskStageKey, TaskStageMark>;

/** How full a task's circle is. A custom stage reads as the built-in one it follows. */
export function taskStageMark(
  item: Pick<ProjectTask, "stage" | "state">,
  stages: ReadonlyArray<TaskStage>,
): TaskStageMark {
  if (
    (item.state === "archived" || item.state === "stopped") &&
    (item.stage === "done" || item.stage === "released")
  )
    return "none";
  if (!item.stage || stages.some(({ key, hidden }) => key === item.stage && hidden)) return "none";
  if (isWellKnownTaskStageKey(item.stage))
    return STAGE_MARK[item.stage] === "done" && item.state !== "complete"
      ? "full"
      : STAGE_MARK[item.stage];
  const before = stages
    .slice(
      0,
      Math.max(
        0,
        stages.findIndex(({ key }) => key === item.stage),
      ),
    )
    .findLast(({ key }) => isWellKnownTaskStageKey(key));
  return before && !before.hidden ? STAGE_MARK[before.key as WellKnownTaskStageKey] : "start";
}

/** The track shows only visible steps. Stopping or archiving a task never completes a step. */
export function workProgress(row: ProjectWorkRow, stages: readonly TaskStage[], m: M) {
  const visible = stages.filter(
    ({ key, hidden }) => !hidden && (key === row.stage || (key !== "queued" && key !== "released")),
  );
  const at = visible.findIndex(({ key }) => key === row.stage);
  if (at < 0) return [];
  const complete = successful(row);
  return visible.map((stage, index) => ({
    key: stage.key,
    label: taskStageName(stage, m, stage.key === "done" && row.delivery === "merged"),
    reached: index < at || (complete && index === at),
    current: index === at && !complete,
  }));
}

export function successful(row: ProjectWorkRow) {
  return (
    row.state === "complete" &&
    row.reason !== "turn-ended" &&
    !row.chatOnly &&
    (!!row.delivery || row.stage === "done" || row.stage === "released")
  );
}

/** A task with its dedicated reviewers and immediate dependents. */
export interface WorkNode {
  readonly row: ProjectWorkRow;
  /** Active dedicated reviews whose original assignment is still visible. */
  readonly helpers: ReadonlyArray<ProjectWorkRow>;
  readonly kids: ReadonlyArray<WorkNode>;
  /** How it follows the row it hangs under. */
  readonly follows?: "next" | "then" | "answer" | "dependency";
  readonly directDependents?: number;
  readonly needsYou?: true;
}

const isFinished = ({ state }: ProjectWorkRow) =>
  state === "complete" || state === "stopped" || state === "archived";
/** An idle task with a review running counts as working. */
export const workNodeState = ({ row, helpers }: WorkNode): ProjectTaskState =>
  helpers.length && !isLoud(row) ? "working" : row.state;

export function workNodeLabel(node: WorkNode, m: M) {
  const state = workNodeState(node);
  return state === node.row.state
    ? projectWorkStateLabel(node.row, m)
    : projectTaskStateLabel(state, m);
}

const isLoud = ({ state }: ProjectWorkRow) => state === "needs-you" || state === "blocked";

/**
 * Draws chains in the list. A helper folds into the open task it helps. A task waiting only on
 * another listed task hangs under it, two levels deep at most; a longer chain continues at the
 * second level. `pinned` rows stay where they are, as do rows that need the user or are blocked.
 */
export function workTree(
  rows: ReadonlyArray<ProjectWorkRow>,
  pinned: ReadonlySet<ThreadId> = new Set(),
): ReadonlyArray<WorkNode> {
  const open = new Map(
    rows.filter((row) => !isFinished(row)).map((row) => [row.threadId, row] as const),
  );
  const helpers = new Map<ThreadId, ProjectWorkRow[]>();
  const helping = new Set<ThreadId>();
  const dependencies = new Map<ThreadId, number>();
  for (const row of open.values()) {
    for (const id of new Set(row.task?.dependsOn)) {
      if (id !== row.threadId) dependencies.set(id, (dependencies.get(id) ?? 0) + 1);
    }
  }
  const reviewers = new Set(rows.flatMap((row) => row.reviewOf ?? []));
  for (const row of open.values()) {
    const target = row.reviewOf && open.get(row.reviewOf);
    if (
      !target ||
      target.reviewOf ||
      !target.task ||
      target.queuedLaunch ||
      target.threadId === row.threadId ||
      target.projectId !== row.projectId ||
      target.ownerThreadId !== row.ownerThreadId ||
      target.ownerThreadId === target.threadId ||
      pinned.has(target.threadId) ||
      pinned.has(row.threadId) ||
      row.state !== "working" ||
      row.queuedLaunch ||
      !row.agents?.length ||
      row.task?.dependsOn?.length ||
      row.task?.waitFor ||
      row.task?.missingDependency ||
      dependencies.has(row.threadId) ||
      reviewers.has(row.threadId) ||
      !(
        target.state === "working" ||
        ((target.state === "waiting" || target.state === "ready") &&
          // A tracked task with an unwatched draft has no reason.
          (!target.reason ||
            target.reason === "review" ||
            target.reason === "checks" ||
            target.reason === "merge"))
      )
    )
      continue;
    helping.add(row.threadId);
    helpers.set(target.threadId, [...(helpers.get(target.threadId) ?? []), row]);
  }
  const parent = new Map<ThreadId, ThreadId>();
  for (const row of open.values()) {
    if (helping.has(row.threadId) || pinned.has(row.threadId) || isLoud(row)) continue;
    if (row.reason !== "dependencies" || row.task?.waitFor || row.task?.missingDependency) continue;
    const ids = [...new Set(row.task?.dependsOn)];
    const on = ids.length === 1 && ids[0] ? open.get(ids[0]) : undefined;
    if (
      on &&
      on.projectId === row.projectId &&
      on.threadId !== row.threadId &&
      !helping.has(on.threadId)
    )
      parent.set(row.threadId, on.threadId);
  }
  // A cycle has no top row, so its members stay flat.
  for (const id of Array.from(parent.keys())) {
    const seen = new Set([id]);
    for (let at = parent.get(id); at; at = parent.get(at)) {
      if (seen.has(at)) {
        for (const member of seen) parent.delete(member);
        break;
      }
      seen.add(at);
    }
  }
  const children = new Map<ThreadId, ProjectWorkRow[]>();
  for (const row of rows) {
    const on = parent.get(row.threadId);
    if (on) children.set(on, [...(children.get(on) ?? []), row]);
  }
  const build = (row: ProjectWorkRow, depth: number): WorkNode[] => {
    const below = (children.get(row.threadId) ?? []).flatMap((kid) => build(kid, depth + 1));
    const node: WorkNode = {
      row,
      helpers: helpers.get(row.threadId) ?? [],
      kids: depth < 2 ? below : [],
      directDependents: dependencies.get(row.threadId) ?? 0,
      ...(pinned.has(row.threadId) ? { needsYou: true as const } : {}),
      ...(depth === 0 ? {} : { follows: depth > 2 ? "dependency" : depth === 1 ? "next" : "then" }),
    };
    return depth < 2 ? [node] : [node, ...below];
  };
  return rows
    .filter((row) => !helping.has(row.threadId) && !parent.has(row.threadId))
    .map((row) => {
      const [node] = build(row, 0);
      const asks = row.state === "needs-you" || pinned.has(row.threadId);
      return asks
        ? { ...node!, kids: node!.kids.map((kid) => ({ ...kid, follows: "answer" as const })) }
        : node!;
    });
}

const WAITING_ON = {
  checks: msg({ context: "what tasks wait on, in a list" })`checks`,
  review: msg({ context: "what tasks wait on, in a list" })`a review`,
  merge: msg({ context: "what tasks wait on, in a list" })`a merge`,
  release: msg({ context: "what tasks wait on, in a list" })`a release`,
  install: msg({ context: "what tasks wait on, in a list" })`an install`,
  approval: msg({ context: "what tasks wait on, in a list" })`an approval`,
  external: msg({ context: "what tasks wait on, in a list" })`something outside`,
  dependencies: msg({ context: "what tasks wait on, in a list" })`another task`,
  "usage-reset": msg({ context: "what tasks wait on, in a list" })`a usage reset`,
  agents: msg({ context: "what tasks wait on, in a list" })`another chat`,
  queued: msg("Queued"),
  held: msg("Queue paused"),
  snoozed: msg({ context: "what tasks wait on, in a list" })`a snooze`,
} as const;

/** "checks, a review, a usage reset": what a folded group waits on, most common first. */
function waitingDigest(nodes: ReadonlyArray<WorkNode>, m: M) {
  const counts = new Map<keyof typeof WAITING_ON, number>();
  for (const { row } of nodes) {
    const key =
      row.state === "snoozed"
        ? row.state
        : (row.reason ?? (row.state === "queued" ? row.state : null));
    if (key && key in WAITING_ON) {
      const known = key as keyof typeof WAITING_ON;
      counts.set(known, (counts.get(known) ?? 0) + 1);
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([key]) => m(WAITING_ON[key]))
    .join(", ");
}

/** A short list shows its waiting tasks. A long one, or one that needs the user, folds them. */
const WAITING_OPEN_LIMIT = 6;

/**
 * The Work view: what needs the user, then blocked, working, waiting and finished tasks, each once.
 * Waiting tasks are one list, since each row says what it waits on.
 */
export function workView(
  rows: ReadonlyArray<ProjectWorkRow>,
  prompts: ReadonlyArray<WorkPrompt>,
  query: string,
  m: M,
) {
  const sections = projectWorkSections(rows, prompts, "all", query, m);
  const asked = new Set(
    sections.answers.flatMap(({ tasks }) => tasks.map((task) => task.threadId)),
  );
  const visibleRows = [
    ...sections.answers.flatMap(({ tasks }) => tasks),
    ...sections.blocked,
    ...sections.working,
    ...sections.waiting.flatMap(({ rows }) => rows),
    ...sections.finished,
  ];
  const nodes = new Map(
    workTree(visibleRows, asked).map((node) => [node.row.threadId, node] as const),
  );
  const top = (group: ReadonlyArray<ProjectWorkRow>) =>
    group.flatMap((row) => nodes.get(row.threadId) ?? []);
  const leaf = (row: ProjectWorkRow): WorkNode => ({ row, helpers: [], kids: [] });
  const idle = top(sections.waiting.flatMap((group) => group.rows));
  const waiting = idle.filter((node) => !node.helpers.length);
  const size = (list: ReadonlyArray<WorkNode>): number =>
    list.reduce((sum, node) => sum + 1 + size(node.kids), 0);
  const finished = sections.finished;
  return {
    answers: sections.answers.map((answer) => ({
      ...answer,
      nodes: answer.tasks.map((row) => nodes.get(row.threadId) ?? leaf(row)),
    })),
    answerCount: sections.answerCount,
    blocked: top(sections.blocked),
    working: [...top(sections.working), ...idle.filter((node) => node.helpers.length)],
    waiting,
    waitingCount: size(waiting),
    waitingDigest: waitingDigest(waiting, m),
    waitingOpen: sections.answers.length === 0 && size(waiting) <= WAITING_OPEN_LIMIT,
    done: finished.filter(successful).map(leaf),
    otherOutcomes: finished.filter((row) => !successful(row)).map(leaf),
    empty: rows.length === 0 && sections.answers.length === 0,
  };
}

/**
 * Only the loaded page is counted, so more pages make it "40+". Later pages, and an empty page with
 * more to load, show no count.
 */
export function workFinishedCount(view: WorkView, more: boolean, laterPage: boolean) {
  const count = view.done.length + view.otherOutcomes.length;
  return laterPage || (more && !count) ? "" : `${count}${more ? "+" : ""}`;
}

export type WorkView = ReturnType<typeof workView>;

function flattenNodes(list: ReadonlyArray<WorkNode>): WorkNode[] {
  return list.flatMap((node) => [node, ...flattenNodes(node.kids)]);
}

/** Every row in the order it is drawn, for keyboard movement and for finding the selected task. */
export function workViewNodes(
  view: WorkView,
  waitingOpen = true,
  finishedOpen = true,
): ReadonlyArray<WorkNode> {
  return flattenNodes([
    ...view.answers.flatMap(({ nodes }) => nodes),
    ...view.blocked,
    ...view.working,
    ...(waitingOpen ? view.waiting : []),
    ...(finishedOpen ? [...view.done, ...view.otherOutcomes] : []),
  ]);
}

/** The header's standing line: "2 need you" and, once something shipped, "3 shipped today". */
export function workStanding(need: number, shipped: number | undefined, m: M, complete = true) {
  return {
    need:
      need === 0
        ? complete
          ? m(msg("Nothing needs you"))
          : ""
        : m(
            msg`${plural({ count: need }, { one: part`${{ count: need }} needs you`, other: part`${{ count: need }} need you` })}`,
          ),
    shipped: shipped ? m(msg`${{ count: shipped }} shipped today`) : null,
  };
}

/** The start of the viewer's day, which is when "shipped today" starts counting. */
export function startOfToday(now: number) {
  const day = DateTime.toDate(DateTime.makeUnsafe(now));
  day.setHours(0, 0, 0, 0);
  return day.toISOString();
}

export interface WorkFactContext {
  readonly m: M;
  readonly now: number;
  /** The display name of a provider instance, when this client knows it. */
  readonly agentName: (agent: NonNullable<ProjectTask["agents"]>[number]) => string | undefined;
}

export interface WorkFact {
  readonly text: string;
  readonly bad?: true;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayClock = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
function timeLabel(iso: string, now: number) {
  const at = DateTime.toDate(DateTime.makeUnsafe(iso));
  const today = at.toDateString() === DateTime.toDate(DateTime.makeUnsafe(now)).toDateString();
  return (today ? clock : dayClock).format(at);
}

const stageLabel = (row: ProjectWorkRow, m: M) =>
  row.stage
    ? (row.stageLabel ?? taskStageName({ key: row.stage }, m, row.delivery === "merged"))
    : undefined;

function helperLabel(node: WorkNode, { m, agentName }: WorkFactContext) {
  const helper = node.helpers.find((row) => !isFinished(row));
  if (!helper) return null;
  const agent = helper.agents?.[0] && agentName(helper.agents[0]);
  return agent ? m(msg`Review by ${{ agent }}`) : m(msg("Review in progress"));
}

/** A row sits under "Waiting" already, so its fact names only what it waits on. */
const SHORT_REASON = {
  checks: msg({ context: "what a waiting task waits on" })`Checks`,
  review: msg({ context: "what a waiting task waits on" })`Review`,
  approval: msg({ context: "what a waiting task waits on" })`Approval`,
  external: msg({ context: "what a waiting task waits on" })`Outside dependency`,
  release: msg({ context: "what a waiting task waits on" })`Release`,
  install: msg({ context: "what a waiting task waits on" })`Install`,
  dependencies: msg({ context: "what a waiting task waits on" })`Another task`,
  agents: msg({ context: "what a waiting task waits on" })`Another chat`,
} as const;

/**
 * The one thing a row says beside its title, from recorded state only: how long it has worked, the
 * check count, who reviews it, when a limit lifts, or what it follows. Null when the row's group
 * already says it, as for a task that needs the user.
 */
export function workFact(node: WorkNode, context: WorkFactContext): WorkFact | null {
  const { m, now } = context;
  const { row } = node;
  const number = row.pullRequest?.number;
  if (node.follows === "next")
    return { text: m(msg({ context: "the task that starts next" })`Next`) };
  if (node.follows === "then")
    return { text: m(msg({ context: "the task after the next" })`Then`) };
  if (node.follows === "answer") return { text: m(msg("After your answer")) };
  if (node.follows === "dependency" && !row.waitsOn?.length)
    return { text: m(msg("Another task")) };
  const ago = row.deliveredAt ? formatRelativeTimeLabel(row.deliveredAt, m, now) : null;
  const dated = (text: string) => (ago ? `${text} · ${ago}` : text);
  switch (row.state) {
    case "needs-you":
      return null;
    case "blocked": {
      const text =
        number === undefined
          ? (projectTaskCauseLabel(row, m) ?? projectWorkStateLabel(row, m))
          : row.reason === "checks-failed"
            ? m(msg`Checks failed on #${{ number }}`)
            : row.reason === "conflicts"
              ? m(msg`Conflicts on #${{ number }}`)
              : row.reason === "changes-requested"
                ? m(msg`Changes requested on #${{ number }}`)
                : (projectTaskCauseLabel(row, m) ?? projectWorkStateLabel(row, m));
      return { text, bad: true };
    }
    case "working": {
      const helper = helperLabel(node, context);
      if (helper && row.stage === "review") return { text: helper };
      const stage = stageLabel(row, m) ?? projectWorkStateLabel(row, m);
      const elapsed =
        row.since && Date.parse(row.since) <= now
          ? formatCompactRelativeTime(row.since, m, now)
          : "";
      return { text: elapsed ? `${stage} · ${elapsed}` : stage };
    }
    case "complete":
      if (row.reason === "turn-ended" || row.chatOnly)
        return { text: projectTaskReasonLabel("turn-ended", m) };
      return {
        text: dated(
          row.delivery === "merged" && number !== undefined
            ? m(msg`Merged #${{ number }}`)
            : row.delivery
              ? orchestratorEvidenceLabel(row.delivery, m)
              : (stageLabel(row, m) ?? projectWorkStateLabel(row, m)),
        ),
      };
    case "stopped":
    case "archived":
      return {
        text: projectTaskCauseLabel(row, m) ?? projectWorkStateLabel(row, m),
      };
    case "snoozed":
      return {
        text: row.snoozedUntil
          ? m(msg`Snoozed until ${{ time: timeLabel(row.snoozedUntil, now) }}`)
          : projectWorkStateLabel(row, m),
      };
    default:
      break;
  }
  const helper = helperLabel(node, context);
  if (helper && row.reason !== "checks") return { text: helper };
  switch (row.reason) {
    case "checks":
      if (number === undefined) break;
      return {
        text:
          row.pullRequest?.checksTotal === undefined
            ? m(msg`Checks on #${{ number }}`)
            : m(
                msg`Checks on #${{ number }} · ${{ done: row.pullRequest.checksDone ?? 0 }} of ${{ total: row.pullRequest.checksTotal }}`,
              ),
      };
    case "review":
      if (number === undefined) break;
      return { text: m(msg`Review on #${{ number }}`) };
    case "merge":
      if (row.cause === "approval-unknown") break;
      return {
        text:
          number === undefined ? m(msg("Awaiting merge")) : m(msg`Awaiting merge #${{ number }}`),
      };
    case "usage-reset":
      if (!row.resetAt) break;
      return { text: m(msg`Usage resets ${{ time: timeLabel(row.resetAt, now) }}`) };
    case "dependencies": {
      const first = row.waitsOn?.[0];
      if (!first) break;
      const title = first.projectTitle ? `${first.projectTitle} · ${first.title}` : first.title;
      const more = (row.task?.dependsOn?.length ?? row.waitsOn?.length ?? 1) - 1;
      return {
        text: more
          ? m(msg`Depends on ${{ title }} and ${{ count: more }} more`)
          : m(msg`Depends on ${{ title }}`),
      };
    }
    default:
      break;
  }
  if (row.reason && row.reason in SHORT_REASON)
    return { text: m(SHORT_REASON[row.reason as keyof typeof SHORT_REASON]) };
  return {
    text: projectTaskCauseLabel(row, m) ?? stageLabel(row, m) ?? projectWorkStateLabel(row, m),
  };
}

/** A fact and its action name the same PR even if the chat has several. */
export function workPullRequest(row: ProjectWorkRow, chat: EnvironmentThreadShell | null) {
  const links = chat ? ownThreadPullRequests(assignmentChat(chat, row.task)) : [];
  const target = row.pullRequest ?? (links.length === 1 ? links[0] : undefined);
  if (!target || !isWebUrl(target.url)) return null;
  const { host, repository, number, url } = target;
  const snapshot = links.find((link) => threadPullRequestKeysEqual(link, target))?.snapshot;
  return {
    number,
    title: snapshot?.title ?? null,
    state: snapshot?.state ?? null,
    isDraft: snapshot?.isDraft ?? false,
    target: { projectId: row.projectId, host, repository, number, url },
  };
}

export function workTaskAction(node: WorkNode, chat: EnvironmentThreadShell | null) {
  const { row } = node;
  if (
    node.needsYou ||
    row.state === "needs-you" ||
    row.archived ||
    row.queuedLaunch ||
    row.creation ||
    isOrchestratorThreadId(row.threadId) ||
    row.state === "working" ||
    row.state === "queued" ||
    (chat &&
      (isThreadWorking(chat) ||
        chat.hasPendingApprovals ||
        chat.hasPendingUserInput ||
        chat.pendingSubagentRequest ||
        chat.pendingGuestMessageCount ||
        (chat.linkOrigin && linkOriginIsFenced(chat.linkOrigin))))
  )
    return null;
  if (row.state === "snoozed") return "wake";
  if (isFinished(row)) return "reopen";
  return chat ? "finish" : null;
}

/** The agents on a task: whoever works in its chat, then the ones that check it. */
export interface WorkAgent {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly agent: NonNullable<ProjectTask["agents"]>[number] | undefined;
  /** What it does here: the stage it is in, or the helper task's own title. */
  readonly what: string;
  /** Whether it is at work now, which is when its logo keeps its color. */
  readonly active: boolean;
  readonly queued: boolean;
}

export function workAgents(node: WorkNode, m: M): ReadonlyArray<WorkAgent> {
  const { row } = node;
  const own: WorkAgent = {
    key: row.threadId,
    threadId: row.queuedLaunch ? row.ownerThreadId : row.threadId,
    agent: row.agents?.[0],
    what:
      row.state === "working"
        ? (stageLabel(row, m) ?? projectWorkStateLabel(row, m))
        : projectWorkStateLabel(row, m),
    active: row.state === "working",
    queued: row.queuedLaunch === true,
  };
  return [
    own,
    ...node.helpers.map((helper): WorkAgent => ({
      key: helper.threadId,
      threadId: helper.queuedLaunch ? helper.ownerThreadId : helper.threadId,
      agent: helper.agents?.[0],
      what: `${helper.title} · ${projectWorkStateLabel(helper, m)}`,
      active: helper.state === "working",
      queued: helper.queuedLaunch === true,
    })),
  ];
}

/**
 * State and remaining gates, independent of the row's place in a dependency chain. Under its own
 * row it leaves out a fact the row already shows; a pane beside the list repeats it.
 */
export function workSummary(node: WorkNode, context: WorkFactContext, pane: boolean) {
  const { m, now } = context;
  const { row } = node;
  const parts: string[] = [];
  if (row.state === "working" && row.since) {
    const stage = stageLabel(row, m) ?? projectWorkStateLabel(row, m);
    const elapsed = formatCompactRelativeTime(row.since, m, now);
    parts.push(elapsed ? m(msg`${{ stage }} for ${{ elapsed }}.`) : stage);
  } else if (row.state === "needs-you") {
    parts.push(projectTaskCauseLabel(row, m) ?? projectWorkStateLabel(row, m));
  } else {
    const { follows: _, ...detail } = node;
    const fact = workFact(detail, context);
    if (fact && (pane || fact.text !== workFact(node, context)?.text)) parts.push(`${fact.text}.`);
  }
  const wait = row.task?.waitFor;
  if (wait && row.reason !== wait && !isFinished(row)) parts.push(projectTaskReasonLabel(wait, m));
  const count = node.directDependents ?? node.kids.length;
  if (count)
    parts.push(
      m(
        msg`${plural({ count }, { one: part`${{ count }} task depends on this.`, other: part`${{ count }} tasks depend on this.` })}`,
      ),
    );
  return parts.join(" ");
}

/** A project's place in the Global list: what moves there, and how much waits. */
export interface GlobalWorkProject {
  readonly projectId: ProjectId;
  readonly shipped: number;
  readonly moving: ReadonlyArray<WorkNode>;
  readonly waiting: ReadonlyArray<WorkNode>;
  readonly waitingCount: number;
  readonly waitingDigest: string;
  readonly finished: ReadonlyArray<WorkNode>;
}

export type WorkFilter = "all" | ProjectTaskState | "shipped" | "finished" | "finished-today";

export function workFilterLabel(filter: WorkFilter, m: M) {
  switch (filter) {
    case "all":
      return "";
    case "shipped":
      return m(msg("Shipped today"));
    case "finished":
      return m(msg("Finished"));
    case "finished-today":
      return m(msg("Finished today"));
    default:
      return projectTaskStateLabel(filter, m);
  }
}

export interface WorkBrowse {
  readonly query: string;
  readonly filter: WorkFilter;
  readonly pages: readonly ProjectTaskCursor[];
}
export const initialWorkBrowse: WorkBrowse = { query: "", filter: "all", pages: [] };

function workFilterInput(filter: WorkFilter, since: string) {
  switch (filter) {
    case "all":
    case "finished":
      return {};
    case "shipped":
      return { deliveredSince: since };
    case "finished-today":
      return { finishedSince: since };
    default:
      return { state: filter };
  }
}

export function projectWorkInput(
  projectId: ProjectId,
  group: ProjectTaskGroup,
  browse: WorkBrowse,
  today: string,
) {
  const { filter, query, pages } = browse;
  const cursor = pages.at(-1);
  const selection = workFilterInput(filter, today);
  const matches =
    filter === "all" ||
    (selection.state
      ? projectTaskGroup(selection.state) === group
      : filter === "shipped"
        ? group === "open"
        : group === "finished");
  const input: ProjectTasksInput = {
    projectId,
    query: query.trim().slice(0, 256),
    ...(cursor ? { cursor } : {}),
    ...(group === "open" || filter !== "all" ? { shippedSince: today } : {}),
    ...(filter !== "shipped" ? { group } : {}),
    ...selection,
  };
  return { matches, input };
}

export function projectWorkView(
  current: readonly ProjectWorkRow[],
  closed: readonly ProjectWorkRow[],
  prompts: readonly WorkPrompt[],
  query: string,
  filter: WorkFilter,
  m: M,
) {
  const seen = new Set(current.map((row) => row.threadId));
  const rows = [...current, ...closed.filter((row) => !seen.has(row.threadId))];
  return workView(
    rows,
    promptsForRows(prompts, rows, filter === "all" || filter === "needs-you"),
    query,
    m,
  );
}

function promptsForRows(
  prompts: readonly WorkPrompt[],
  rows: readonly ProjectWorkRow[],
  all: boolean,
) {
  if (all) return prompts;
  const ids = new Set(rows.map((row) => row.threadId));
  return prompts.filter(
    (prompt) => ids.has(prompt.chat.id) || prompt.tasks.some((task) => ids.has(task.id)),
  );
}

export function overviewInput(browse: WorkBrowse, shippedSince: string): WorkOverviewInput {
  const cursor = browse.pages.at(-1);
  return {
    query: browse.query.trim().slice(0, 256),
    shippedSince,
    ...workFilterInput(browse.filter, shippedSince),
    ...(cursor ? { cursor } : {}),
  };
}

export function globalWork(
  {
    environmentId,
    input,
    projectIds,
    data,
    standings,
    arrangement,
    canWrite,
    prompts,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: WorkOverviewInput;
    readonly projectIds: readonly ProjectId[];
    readonly data: WorkOverview | null;
    readonly standings: ReadonlyMap<string, ProjectStanding>;
    readonly arrangement: OrchestratorArrangement;
    readonly canWrite: boolean;
    readonly prompts: readonly WorkPrompt[];
  },
  m: M,
) {
  const counts = new Map(
    data?.projects.map(({ projectId, shipped }) => [projectId, shipped] as const),
  );
  const ids = new Set(data ? counts.keys() : projectIds);
  if (!data) {
    for (const lead of arrangement.orchestrators)
      if (lead.environmentId === environmentId) ids.add(lead.projectId);
    for (const entry of arrangement.globalByEnvironmentId.get(environmentId)?.queue ?? [])
      if (entry.projectId) ids.add(entry.projectId);
  }
  const rows = new Map<ThreadId, ProjectWorkRow>();
  const query = input.query ?? "";
  const filtered = !!query || !!input.deliveredSince || !!input.finishedSince || !!input.state;
  const byProject = Arr.groupBy(data?.items ?? [], (row) => row.projectId);
  const leads = Arr.groupBy(arrangement.orchestrators, (lead) => lead.projectId);
  for (const projectId of ids) {
    const page = projectWorkPage(
      environmentId,
      {
        ...input,
        projectId,
        query,
        ...(input.finishedSince
          ? { group: "finished" as const }
          : !filtered
            ? { group: "open" as const }
            : {}),
      },
      data ? { items: byProject[projectId] ?? [], nextCursor: data.nextCursor } : null,
      standings,
      arrangement,
      canWrite,
      [],
      undefined,
      undefined,
      leads[projectId] ?? [],
    );
    for (const row of page.items) {
      if (!rows.has(row.threadId) || !row.queuedLaunch) rows.set(row.threadId, row);
    }
  }
  // Blend live chats before slicing. A local row can move even a full server page's tail.
  const { items, nextCursor } = sliceWorkPage([...rows.values()], data?.nextCursor ?? null);
  const includeAll =
    !input.deliveredSince && !input.finishedSince && (!input.state || input.state === "needs-you");
  const view = workView(items, promptsForRows(prompts, items, includeAll), query, m);
  const grouped = (nodes: readonly WorkNode[]) => Arr.groupBy(nodes, (node) => node.row.projectId);
  const visibleWait = ({ row }: WorkNode) =>
    filtered || row.waitsOn?.some((task) => task.projectId !== row.projectId);
  const movingByProject = grouped([
    ...view.blocked,
    ...view.working,
    ...view.waiting.filter(visibleWait),
  ]);
  const waitingByProject = grouped(view.waiting.filter((node) => !visibleWait(node)));
  const finishedByProject = grouped([...view.done, ...view.otherOutcomes]);
  const asked = new Set(
    view.answers.flatMap((answer) => answer.tasks.map(({ projectId }) => projectId)),
  );
  const complete = !!data && !filtered && !nextCursor && !input.cursor;
  const projects: GlobalWorkProject[] = [];
  const quiet: ProjectId[] = [];
  for (const projectId of ids) {
    const moving = movingByProject[projectId] ?? [];
    const waiting = waitingByProject[projectId] ?? [];
    const finished = finishedByProject[projectId] ?? [];
    const shipped = counts.get(projectId) ?? 0;
    if (!moving.length && !waiting.length && !finished.length && !(complete && shipped)) {
      if (complete && !asked.has(projectId)) quiet.push(projectId);
      continue;
    }
    projects.push({
      projectId,
      shipped,
      moving,
      waiting,
      finished,
      waitingCount: flattenNodes(waiting).length,
      waitingDigest: waitingDigest(waiting, m),
    });
  }
  projects.sort((a, b) => Number(b.moving.length > 0) - Number(a.moving.length > 0));
  return {
    answers: view.answers,
    answerCount: view.answerCount,
    projects,
    quiet,
    shipped: data ? [...counts.values()].reduce((sum, count) => sum + count, 0) : undefined,
    nextCursor,
    complete,
  };
}

export type GlobalWork = ReturnType<typeof globalWork>;

export function globalWorkNodes(work: GlobalWork, expanded: ReadonlySet<ProjectId>) {
  return flattenNodes([
    ...work.answers.flatMap(({ nodes }) => nodes),
    ...work.projects.flatMap(({ projectId, moving, waiting, finished }) => [
      ...moving,
      ...(expanded.has(projectId) ? waiting : []),
      ...finished,
    ]),
  ]);
}

export function toggleWorkProject(expanded: ReadonlySet<ProjectId>, id: ProjectId) {
  const next = new Set(expanded);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}
