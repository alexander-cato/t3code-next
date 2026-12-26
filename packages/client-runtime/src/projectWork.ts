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
import * as Atom from "effect/reactivity/Atom";
import { msg, type M } from "gt-i18n";

import {
  orchestratorHubChats,
  type OrchestratorRequestRow,
  ownThreadPullRequests,
  type ProjectStanding,
  projectStandingKey,
  projectTaskReasonLabel,
  projectWorkStateLabel,
  type ProjectWorkRow,
} from "./orchestratorPresentation.ts";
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
