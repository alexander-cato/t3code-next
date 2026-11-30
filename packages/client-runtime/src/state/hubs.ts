import { WS_METHODS } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createHubEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  /** First task pages and configuration for one coordinator. */
  const snapshot = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:hubs:snapshot",
    tag: WS_METHODS.hubsSubscribe,
  });
  return {
    snapshot,
    configure: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hubs:configure",
      tag: WS_METHODS.hubsConfigure,
    }),
    task: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hubs:task",
      tag: WS_METHODS.hubsTask,
    }),
    tasksPage: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hubs:tasks-page",
      tag: WS_METHODS.hubsTasksPage,
      refreshTrigger: ({ environmentId, input }) =>
        snapshot({ environmentId, input: { coordinatorThreadId: input.coordinatorThreadId } }),
    }),
    /** The Hub's file list (`list`) or one file's text (`read`). */
    documents: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hubs:documents",
      tag: WS_METHODS.hubsReadDocuments,
      // Workers write memory and notes as they go, and a new library folder holds other files,
      // so any Hub change reads them again.
      refreshTrigger: ({ environmentId, input }) => {
        const live = snapshot({
          environmentId,
          input: { coordinatorThreadId: input.coordinatorThreadId },
        });
        return Atom.make((get) => {
          const hub = Option.getOrUndefined(AsyncResult.value(get(live)));
          if (!hub) return undefined;
          const latest = hub.tasks.reduce(
            (newest, task) => (task.updatedAt > newest ? task.updatedAt : newest),
            "",
          );
          return `${hub.config?.libraryName ?? ""}:${latest}`;
        });
      },
    }),
    writeDocument: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hubs:write-document",
      tag: WS_METHODS.hubsWriteDocument,
    }),
  };
}
