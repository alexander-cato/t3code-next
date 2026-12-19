import {
  createEnvironmentTodosAtoms,
  createTodosEnvironmentAtoms,
} from "@t3tools/client-runtime/state/todos";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";
import { serverEnvironment } from "./server.ts";

export const todosEnvironment = createTodosEnvironmentAtoms(connectionAtomRuntime);

export const { environmentIdsAtom: todoEnvironmentIdsAtom, todosAtom } =
  createEnvironmentTodosAtoms({
    label: "mobile-nitro",
    connectedEnvironmentIdsAtom,
    serverConfigValueAtom: serverEnvironment.configValueAtom,
    list: todosEnvironment.list,
  });
