import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

import {
  type Todo,
  type TodoCreateInput,
  type TodoPriority,
  type TodoStartChatInput,
  type TodoStartChatResult,
  type TodoStatus,
  type TodoSummary,
  type TodoSummaryList,
  TODOS_DONE_LISTED,
  type TodosSubscribeInput,
} from "@t3tools/contracts/todos";

import { WS_METHODS } from "@t3tools/contracts/rpc";

import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** The user's to-dos, which the server keeps apart from any chat. */
export function createTodosEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    list: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:todos:live",
      tag: WS_METHODS.todosSubscribe,
    }),
    /** One to-do with its full notes, for an editor that loads in place. */
    get: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:todos:get",
      tag: WS_METHODS.todosGet,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    /** The same read, for an editor that opens once it is loaded. */
    read: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:read",
      tag: WS_METHODS.todosGet,
    }),
    startChat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:start-chat",
      tag: WS_METHODS.todosStartChat,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:create",
      tag: WS_METHODS.todosCreate,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:update",
      tag: WS_METHODS.todosUpdate,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:delete",
      tag: WS_METHODS.todosDelete,
    }),
  };
}

export interface EnvironmentTodo extends TodoSummary {
  readonly environmentId: EnvironmentId;
}

/** A to-do as its editor holds it. */
export interface OpenedTodo extends Todo {
  readonly environmentId: EnvironmentId;
}

export interface EnvironmentTodos {
  readonly todos: ReadonlyArray<EnvironmentTodo>;
  /** Finished to-dos on every environment, listed or not. */
  readonly doneTotal: number;
  /** Whether any environment has finished to-dos past the limit. */
  readonly hasOlderDone: boolean;
  /** Whether an environment that keeps to-dos has not sent its list yet. */
  readonly loading: boolean;
}

/** Connected environments that keep to-dos, and their to-dos in one sorted list. */
export function createEnvironmentTodosAtoms<E>(input: {
  readonly label: string;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly list: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: TodosSubscribeInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<TodoSummaryList, E>>;
}) {
  const environmentIdsAtom = Atom.make((get) =>
    get(input.connectedEnvironmentIdsAtom).filter(
      (environmentId) =>
        get(input.serverConfigValueAtom(environmentId))?.environment.capabilities.todos === true,
    ),
  ).pipe(Atom.withLabel(`${input.label}-todo-environment-ids`));

  // A longer list keeps the shorter one on screen until it arrives.
  const loaded = (
    get: Atom.AtomContext,
    environmentId: EnvironmentId,
    doneLimit: number,
  ): TodoSummaryList | null => {
    const first = doneLimit <= TODOS_DONE_LISTED;
    const list = AsyncResult.getOrElse(
      get(input.list({ environmentId, input: first ? {} : { doneLimit } })),
      () => null,
    );
    return list ?? (first ? null : loaded(get, environmentId, doneLimit - TODOS_DONE_LISTED));
  };

  const todosAtom = Atom.family((doneLimit: number) =>
    Atom.make((get): EnvironmentTodos => {
      const lists = get(environmentIdsAtom).map((environmentId) => ({
        environmentId,
        list: loaded(get, environmentId, doneLimit),
      }));
      return {
        todos: lists
          .flatMap(({ environmentId, list }) =>
            (list?.todos ?? []).map((todo): EnvironmentTodo => ({ ...todo, environmentId })),
          )
          .sort(compareTodos),
        doneTotal: lists.reduce((total, { list }) => total + (list?.doneTotal ?? 0), 0),
        hasOlderDone: lists.some(({ list }) => (list?.doneTotal ?? 0) > doneLimit),
        loading: lists.some(({ list }) => list === null),
      };
    }).pipe(Atom.withLabel(`${input.label}-environment-todos:${doneLimit}`)),
  );
  return { environmentIdsAtom, todosAtom };
}

export const TODO_STATUSES: ReadonlyArray<TodoStatus> = [
  "backlog",
  "in_progress",
  "review",
  "done",
];
export const TODO_PRIORITIES: ReadonlyArray<TodoPriority> = ["none", "low", "medium", "high"];

export const TODO_STATUS_LABELS: Record<TodoStatus, string | Msg> = {
  backlog: msg({ context: "kanban column" })`Backlog`,
  in_progress: msg({ context: "kanban column" })`In progress`,
  review: msg({ context: "kanban column" })`Needs review`,
  done: msg({ context: "kanban column" })`Done`,
};

export const TODO_PRIORITY_LABELS: Record<TodoPriority, string | Msg> = {
  none: msg({ context: "to-do priority" })`None`,
  low: msg({ context: "to-do priority" })`Low`,
  medium: msg({ context: "to-do priority" })`Medium`,
  high: msg({ context: "to-do priority" })`High`,
};

const PRIORITY_RANK: Record<TodoPriority, number> = { high: 0, medium: 1, low: 2, none: 3 };

/** Unfinished by priority, due day, then age. Finished last, newest first. */
function compareTodos(left: TodoSummary, right: TodoSummary): number {
  if (left.status === "done" || right.status === "done") {
    return (
      Number(left.status === "done") - Number(right.status === "done") ||
      (right.completedAt ?? "").localeCompare(left.completedAt ?? "")
    );
  }
  return (
    PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority] ||
    (left.dueDate ?? "9999-99-99").localeCompare(right.dueDate ?? "9999-99-99") ||
    left.createdAt.localeCompare(right.createdAt)
  );
}

/** To-dos by column, in the order they arrive (the caller sorts). */
export function groupTodosByStatus<T extends Pick<Todo, "status">>(
  todos: ReadonlyArray<T>,
): Record<TodoStatus, ReadonlyArray<T>> {
  const columns: Record<TodoStatus, T[]> = { backlog: [], in_progress: [], review: [], done: [] };
  for (const todo of todos) columns[todo.status].push(todo);
  return columns;
}

/** Whether an unfinished to-do is due on or before `today` (`YYYY-MM-DD`, the viewer's day). */
export function todoDueState(
  todo: Pick<Todo, "status" | "dueDate">,
  today: string,
): "overdue" | "today" | null {
  if (todo.status === "done" || todo.dueDate === null || todo.dueDate > today) return null;
  return todo.dueDate === today ? "today" : "overdue";
}

/** A `YYYY-MM-DD` day as the viewer's locale writes it, without a year when it is this year. */
export function formatTodoDay(day: string, locale: string | undefined, today: string): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  // oxlint-disable-next-line effecttsgo/global-date -- a bare calendar day has no instant; local midnight formats it unshifted
  return new Date(year, month - 1, date).toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
  });
}

type TodoFields = Required<TodoCreateInput>;

/** Only what the user changed, so saving an edit never undoes a move made while it was open. */
export function changedTodoFields(opened: Todo, fields: TodoFields): Partial<TodoFields> {
  return Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => opened[key as keyof TodoFields] !== value),
  );
}

/** The first message of a chat started from a to-do. */
export function todoPrompt(todo: Pick<Todo, "title" | "notes">): string {
  const notes = todo.notes.trim();
  return notes === "" ? todo.title : `${todo.title}\n\n${notes}`;
}

/** Where choosing a to-do's chat leads. */
export type TodoChat =
  | { readonly kind: "thread"; readonly threadId: ThreadId }
  | { readonly kind: "draft"; readonly threadId: ThreadId }
  /** The to-do now links to `threadId`; the client creates that chat's draft from `todo`. */
  | { readonly kind: "new"; readonly threadId: ThreadId; readonly todo: Todo }
  | { readonly kind: "failed"; readonly result: AtomCommandResult<unknown, unknown> };

/**
 * Finds the chat a to-do was handed to, or claims a new one. A client's lists leave out settled,
 * archived and hidden chats, and drafts stay on the device that made them, so only the server can
 * say whether a link is live. Resolves null when the user keeps an unsent chat this device lacks.
 */
export async function resolveTodoChat(input: {
  readonly todo: Pick<Todo, "id" | "threadId">;
  readonly newThreadId: () => ThreadId;
  readonly hasThread: (threadId: ThreadId) => boolean;
  readonly hasDraft: (threadId: ThreadId) => boolean;
  readonly startChat: (
    input: TodoStartChatInput,
  ) => Promise<AtomCommandResult<TodoStartChatResult, unknown>>;
  readonly confirmReplace: () => Promise<boolean>;
}): Promise<TodoChat | null> {
  const local = (threadId: ThreadId): TodoChat | null =>
    input.hasThread(threadId)
      ? { kind: "thread", threadId }
      : input.hasDraft(threadId)
        ? { kind: "draft", threadId }
        : null;
  const known = input.todo.threadId === null ? null : local(input.todo.threadId);
  if (known !== null) return known;

  const threadId = input.newThreadId();
  let replaceThreadId: ThreadId | undefined;
  while (true) {
    const result = await input.startChat({
      id: input.todo.id,
      threadId,
      ...(replaceThreadId === undefined ? {} : { replaceThreadId }),
    });
    if (result._tag === "Failure") return { kind: "failed", result };
    const { todo, chat } = result.value;
    if (chat === "claimed") return { kind: "new", threadId, todo };
    const linked = todo.threadId;
    if (linked === null) return null;
    if (chat === "exists") return { kind: "thread", threadId: linked };
    const draft = local(linked);
    if (draft !== null) return draft;
    if (!(await input.confirmReplace())) return null;
    replaceThreadId = linked;
  }
}
