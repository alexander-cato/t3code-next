import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentTodosAtoms,
  createTodosEnvironmentAtoms,
  type EnvironmentTodo,
  type EnvironmentTodos,
  type OpenedTodo,
} from "@t3tools/client-runtime/state/todos";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TODOS_DONE_LISTED } from "@t3tools/contracts/todos";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export const todosEnvironment = createTodosEnvironmentAtoms(connectionAtomRuntime);

const { environmentIdsAtom, todosAtom } = createEnvironmentTodosAtoms({
  label: "web",
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  list: todosEnvironment.list,
});

/** Every connected environment's to-dos, with its `doneLimit` newest finished ones. */
export function useEnvironmentTodos(doneLimit = TODOS_DONE_LISTED): EnvironmentTodos {
  return useAtomValue(todosAtom(doneLimit));
}

export function useTodoEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(environmentIdsAtom);
}

/** Reads a listed to-do's full notes for the editor; null when that failed, which is reported. */
export function useOpenTodo() {
  const read = useAtomCommand(todosEnvironment.read, "to-do open");
  return async ({ environmentId, id }: EnvironmentTodo): Promise<OpenedTodo | null> => {
    const result = await read({ environmentId, input: { id } });
    return result._tag === "Success" ? { ...result.value, environmentId } : null;
  };
}
