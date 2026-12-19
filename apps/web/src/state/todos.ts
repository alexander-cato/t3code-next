import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentTodosAtoms,
  createTodosEnvironmentAtoms,
  type EnvironmentTodos,
} from "@t3tools/client-runtime/state/todos";
import { type EnvironmentId, TODOS_DONE_LISTED } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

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
