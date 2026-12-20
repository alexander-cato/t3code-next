import {
  createEnvironmentTodosAtoms,
  createTodosEnvironmentAtoms,
} from "@t3tools/client-runtime/state/todos";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";

export const todosEnvironment = createTodosEnvironmentAtoms(connectionAtomRuntime);

export const { environmentIdsAtom: todoEnvironmentIdsAtom, todosAtom } =
  createEnvironmentTodosAtoms({
    label: "mobile",
    connectedEnvironmentIdsAtom,
    serverConfigValueAtom: serverEnvironment.configValueAtom,
    list: todosEnvironment.list,
  });
