import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestratorThreadId,
  type ProjectTask,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import {
  isWellKnownTaskStageKey,
  type TaskStage,
  type WellKnownTaskStageKey,
} from "@t3tools/contracts/taskStage";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural, type M } from "gt-i18n";

import {
  orchestratorEvidenceLabel,
  orchestratorHubChats,
  type OrchestratorRequestRow,
  ownThreadPullRequests,
  type ProjectStanding,
  projectStandingKey,
  projectTaskReasonLabel,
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
      if (chat && chat.deletedAt === null && !isOrchestratorThreadId(chat.id))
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
  readonly projectStandingsAtom: Atom.Atom<ReadonlyMap<string, ProjectStanding>>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly requestRowsAtom: (
    chat: EnvironmentThreadShell,
  ) => Atom.Atom<ReadonlyArray<OrchestratorRequestRow>>;
}) {
  const family = Atom.family((key: string) => {
    const [environmentId, projectId, canWriteSourceControl] = JSON.parse(key) as [
      EnvironmentId,
      ProjectId,
      boolean,
    ];
    return Atom.make((get): ReadonlyArray<WorkPrompt> => {
      const standing = get(input.projectStandingsAtom).get(
        projectStandingKey({ environmentId, projectId }),
      );
      if (!standing) return [];
      const asking = orchestratorHubChats(
        standing,
        standing.leadRequest ?? null,
        canWriteSourceControl,
      )["needs-you"];
      const chats = Object.values(standing.chats).flat();
      const shell = (threadId: ThreadId) =>
        get(input.quietThreadShellAtom({ environmentId, threadId }));
      const prompts = new Map<string, WorkPrompt>();
      for (const chat of asking) {
        for (const request of get(input.requestRowsAtom(chat))) {
          const ref = {
            environmentId: request.source.environmentId,
            threadId: request.source.id,
          };
          const key = (id: string) => JSON.stringify([ref.environmentId, ref.threadId, id]);
          const own = [chat];
          for (const approval of request.approvals) {
            const id = key(approval.requestId);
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
            const id = key(question.requestId);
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
            const id = key(`open:${request.status.phase}`);
            prompts.set(id, { key: id, kind: "open", ref, chat, request, tasks: own });
          }
        }
      }
      return [...prompts.values()];
    }).pipe(Atom.setIdleTTL(0));
  });
  return (
    project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
    canWriteSourceControl: boolean,
  ) => family(JSON.stringify([project.environmentId, project.projectId, canWriteSourceControl]));
}

/** The open requests of every project with an orchestrator in an environment, for the Global list. */
export function createEnvironmentPromptsAtom(input: {
  readonly arrangementAtom: Atom.Atom<{
    readonly orchestrators: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }>;
  }>;
  readonly projectPromptsAtom: ReturnType<typeof createProjectPromptsAtom>;
}) {
  const family = Atom.family((key: string) => {
    const [environmentId, canWrite] = JSON.parse(key) as [EnvironmentId, boolean];
    return Atom.make((get) => {
      const prompts = new Map<ProjectId, ReadonlyArray<WorkPrompt>>();
      for (const lead of get(input.arrangementAtom).orchestrators) {
        if (lead.environmentId !== environmentId) continue;
        prompts.set(
          lead.projectId,
          get(input.projectPromptsAtom({ environmentId, projectId: lead.projectId }, canWrite)),
        );
      }
      return prompts;
    }).pipe(Atom.setIdleTTL(0));
  });
  return (environmentId: EnvironmentId, canWrite: boolean) =>
    family(JSON.stringify([environmentId, canWrite]));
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
export function projectWorkSections(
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
  const asking = new Set<ThreadId>();
  if (filter === "all" || filter === "needs-you") {
    for (const prompt of [...prompts].sort((a, b) => askedAt(a).localeCompare(askedAt(b)))) {
      if (
        term &&
        !promptMatches(prompt, term) &&
        ![prompt.chat, ...prompt.tasks].some(({ id }) => byId.has(id))
      )
        continue;
      asking.add(prompt.chat.id);
      // Requests that share a task share a block, so the task has one row.
      const ids = new Set(prompt.tasks.map((task) => task.id));
      const shared = [...answers].filter(([, { tasks }]) =>
        tasks.some(({ threadId }) => ids.has(threadId)),
      );
      const [key, block] = shared[0] ?? [JSON.stringify([...ids]), { tasks: [], prompts: [] }];
      for (const [other, { tasks, prompts: earlier }] of shared.slice(1)) {
        block.tasks.push(...tasks);
        block.prompts.push(...earlier);
        answers.delete(other);
      }
      for (const task of prompt.tasks) {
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
        if (!asking.has(row.threadId)) answers.set(row.threadId, { tasks: [row], prompts: [] });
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
  if (item.stage === undefined) return "none";
  if (isWellKnownTaskStageKey(item.stage)) return STAGE_MARK[item.stage];
  const before = stages
    .slice(
      0,
      Math.max(
        0,
        stages.findIndex(({ key }) => key === item.stage),
      ),
    )
    .findLast(({ key }) => isWellKnownTaskStageKey(key));
  return before ? STAGE_MARK[before.key as WellKnownTaskStageKey] : "start";
}

/** A task in the list, with the agents that check it and the tasks that start when it finishes. */
export interface WorkNode {
  readonly row: ProjectWorkRow;
  /** Tasks whose plan says they review or check this one. They read as its agents, not as rows. */
  readonly helpers: ReadonlyArray<ProjectWorkRow>;
  readonly kids: ReadonlyArray<WorkNode>;
  /** How it follows the row it hangs under. */
  readonly follows?: "next" | "then" | "answer";
}

const isFinished = ({ state }: ProjectWorkRow) =>
  state === "complete" || state === "stopped" || state === "archived";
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
  for (const row of rows) {
    const target = row.task?.helps;
    if (!target || target === row.threadId || !open.has(target)) continue;
    if (pinned.has(row.threadId) || isLoud(row)) continue;
    helping.add(row.threadId);
    helpers.set(target, [...(helpers.get(target) ?? []), row]);
  }
  const parent = new Map<ThreadId, ThreadId>();
  for (const row of open.values()) {
    if (helping.has(row.threadId) || pinned.has(row.threadId) || isLoud(row)) continue;
    if (row.reason !== "dependencies") continue;
    const on = row.task?.dependsOn?.find(
      (id) => id !== row.threadId && open.has(id) && !helping.has(id),
    );
    if (on) parent.set(row.threadId, on);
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
  const build = (row: ProjectWorkRow, depth: number, answer: boolean): WorkNode[] => {
    const below = (children.get(row.threadId) ?? []).flatMap((kid) => build(kid, depth + 1, false));
    const node: WorkNode = {
      row,
      helpers: helpers.get(row.threadId) ?? [],
      kids: depth < 2 ? below : [],
      ...(depth === 0 ? {} : { follows: answer ? "answer" : depth === 1 ? "next" : "then" }),
    };
    return depth < 2 ? [node] : [node, ...below];
  };
  return rows
    .filter((row) => !helping.has(row.threadId) && !parent.has(row.threadId))
    .map((row) => {
      const [node] = build(row, 0, false);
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
  queued: msg({ context: "what tasks wait on, in a list" })`a free agent`,
  snoozed: msg({ context: "what tasks wait on, in a list" })`a snooze`,
} as const;

/** "checks, a review, a usage reset": what a folded group waits on, most common first. */
export function waitingDigest(nodes: ReadonlyArray<WorkNode>, m: M) {
  const counts = new Map<keyof typeof WAITING_ON, number>();
  for (const { row } of nodes) {
    const key = row.state === "queued" || row.state === "snoozed" ? row.state : row.reason;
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
  const nodes = new Map(workTree(rows, asked).map((node) => [node.row.threadId, node] as const));
  const top = (group: ReadonlyArray<ProjectWorkRow>) =>
    group.flatMap((row) => nodes.get(row.threadId) ?? []);
  const leaf = (row: ProjectWorkRow): WorkNode => ({ row, helpers: [], kids: [] });
  const waiting = top(sections.waiting.flatMap((group) => group.rows));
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
    working: top(sections.working),
    waiting,
    waitingCount: size(waiting),
    waitingDigest: waitingDigest(waiting, m),
    waitingOpen: sections.answers.length === 0 && size(waiting) <= WAITING_OPEN_LIMIT,
    done: finished.filter((row) => row.state === "complete").map(leaf),
    otherOutcomes: finished.filter((row) => row.state !== "complete").map(leaf),
    empty: rows.length === 0 && sections.answers.length === 0,
  };
}

export type WorkView = ReturnType<typeof workView>;

/** Every row in the order it is drawn, for keyboard movement and for finding the selected task. */
export function workViewNodes(view: WorkView): ReadonlyArray<WorkNode> {
  const flat = (list: ReadonlyArray<WorkNode>): WorkNode[] =>
    list.flatMap((node) => [node, ...flat(node.kids)]);
  return flat([
    ...view.answers.flatMap(({ nodes }) => nodes),
    ...view.blocked,
    ...view.working,
    ...view.waiting,
    ...view.done,
    ...view.otherOutcomes,
  ]);
}

/** The header's standing line: "2 need you" and, once something shipped, "3 shipped today". */
export function workStanding(need: number, shipped: number | undefined, m: M) {
  return {
    need:
      need === 0
        ? m(msg("Nothing needs you"))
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
  return agent ? m(msg`Review by ${{ agent }}`) : helper.title;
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
  const ago = formatRelativeTimeLabel(row.updatedAt, m, now);
  const dated = (text: string) => (ago ? `${text} · ${ago}` : text);
  switch (row.state) {
    case "needs-you":
      return null;
    case "blocked": {
      const text =
        number === undefined
          ? row.reason
            ? projectTaskReasonLabel(row.reason, m)
            : projectWorkStateLabel(row, m)
          : row.reason === "checks-failed"
            ? m(msg`Checks failed on #${{ number }}`)
            : row.reason === "conflicts"
              ? m(msg`Conflicts on #${{ number }}`)
              : row.reason === "changes-requested"
                ? m(msg`Changes requested on #${{ number }}`)
                : row.reason
                  ? projectTaskReasonLabel(row.reason, m)
                  : projectWorkStateLabel(row, m);
      return { text, bad: true };
    }
    case "working": {
      const helper = helperLabel(node, context);
      if (helper && row.stage === "review") return { text: helper };
      const stage = stageLabel(row, m) ?? projectWorkStateLabel(row, m);
      const elapsed = row.since ? formatCompactRelativeTime(row.since, m, now) : "";
      return { text: elapsed ? `${stage} · ${elapsed}` : stage };
    }
    case "complete":
      return {
        text: dated(
          row.delivery === "merged" && number !== undefined
            ? m(msg`Merged #${{ number }}`)
            : row.delivery
              ? orchestratorEvidenceLabel(row.delivery, m)
              : m(msg({ context: "a finished task" })`Done`),
        ),
      };
    case "stopped":
    case "archived":
      return { text: dated(projectWorkStateLabel(row, m)) };
    case "snoozed":
      return {
        text: row.snoozedUntil
          ? m(msg`Snoozed until ${{ time: timeLabel(row.snoozedUntil, now) }}`)
          : projectWorkStateLabel(row, m),
      };
    default:
      break;
  }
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
    case "review": {
      const helper = helperLabel(node, context);
      if (helper) return { text: helper };
      if (number === undefined) break;
      return { text: m(msg`Review on #${{ number }}`) };
    }
    case "merge":
      return {
        text:
          number === undefined ? m(msg("Ready to merge")) : m(msg`Ready to merge #${{ number }}`),
      };
    case "usage-reset":
      if (!row.resetAt) break;
      return { text: m(msg`Usage resets ${{ time: timeLabel(row.resetAt, now) }}`) };
    case "dependencies": {
      const first = row.waitsOn?.[0];
      if (!first) break;
      const more = (row.waitsOn?.length ?? 1) - 1;
      return {
        text: more
          ? m(msg`After ${{ title: first.title }} and ${{ count: more }} more`)
          : m(msg`After ${{ title: first.title }}`),
      };
    }
    default:
      break;
  }
  const helper = helperLabel(node, context);
  if (helper) return { text: helper };
  if (row.reason && row.reason in SHORT_REASON)
    return { text: m(SHORT_REASON[row.reason as keyof typeof SHORT_REASON]) };
  return {
    text:
      row.reason && row.reason !== "turn-ended"
        ? projectTaskReasonLabel(row.reason, m)
        : (stageLabel(row, m) ?? projectWorkStateLabel(row, m)),
  };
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
    what: stageLabel(row, m) ?? projectWorkStateLabel(row, m),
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

/** One or two sentences for the selected task: where it stands, then what starts when it is done. */
export function workSummary(node: WorkNode, context: WorkFactContext) {
  const { m, now } = context;
  const { row } = node;
  const parts: string[] = [];
  if (row.state === "working" && row.since) {
    const stage = stageLabel(row, m) ?? projectWorkStateLabel(row, m);
    const elapsed = formatCompactRelativeTime(row.since, m, now);
    parts.push(m(msg`${{ stage }} for ${{ elapsed }}.`));
  } else if (row.state === "needs-you") {
    parts.push(m(msg("It continues once you answer.")));
  } else {
    const fact = workFact({ ...node, kids: [] }, context);
    if (fact) parts.push(`${fact.text}.`);
  }
  const count = node.kids.reduce((sum, kid) => sum + 1 + kid.kids.length, 0);
  if (count)
    parts.push(
      m(
        msg`${plural({ count }, { one: part`${{ count }} task starts when it finishes.`, other: part`${{ count }} tasks start when it finishes.` })}`,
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
  /** The server holds more open tasks than it sent. */
  readonly more: boolean;
}

/**
 * Global Work, in the project view's words: everything that needs the user first, then each
 * project with its blocked and working tasks, and the projects where nothing moves last.
 */
export function globalWork(
  projects: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly rows: ReadonlyArray<ProjectWorkRow>;
    readonly prompts: ReadonlyArray<WorkPrompt>;
    readonly shipped: number;
    readonly more: boolean;
  }>,
  m: M,
) {
  const answers: (WorkView["answers"][number] & { readonly projectId: ProjectId })[] = [];
  const active: GlobalWorkProject[] = [];
  const quiet: ProjectId[] = [];
  let answerCount = 0;
  let shipped = 0;
  for (const project of projects) {
    const view = workView(project.rows, project.prompts, "", m);
    for (const answer of view.answers) answers.push({ ...answer, projectId: project.projectId });
    answerCount += view.answerCount;
    shipped += project.shipped;
    const moving = [...view.blocked, ...view.working];
    if (!moving.length && !view.waiting.length && !view.answers.length && !project.shipped) {
      quiet.push(project.projectId);
      continue;
    }
    active.push({
      projectId: project.projectId,
      shipped: project.shipped,
      moving,
      waiting: view.waiting,
      waitingCount: view.waitingCount,
      waitingDigest: view.waitingDigest,
      more: project.more,
    });
  }
  // Projects with something moving come before ones that only wait.
  active.sort((a, b) => Number(b.moving.length > 0) - Number(a.moving.length > 0));
  return { answers, answerCount, projects: active, quiet, shipped };
}

export type GlobalWork = ReturnType<typeof globalWork>;
