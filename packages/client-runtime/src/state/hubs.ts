import { type HubDocumentAction, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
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
  /** The Hub's file list (`list`) or one file's text (`read`). */
  const documents = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hubs:documents",
    tag: WS_METHODS.hubsReadDocuments,
    // Workers write memory and notes as they go, so any task change reads them again.
    refreshTrigger: ({ environmentId, input }) => {
      const live = snapshot({
        environmentId,
        input: { coordinatorThreadId: input.coordinatorThreadId },
      });
      return Atom.make((get) => {
        const hub = Option.getOrUndefined(AsyncResult.value(get(live)));
        if (!hub) return undefined;
        return hub.tasks.reduce(
          (newest, task) => (task.updatedAt > newest ? task.updatedAt : newest),
          "",
        );
      });
    },
  });
  return {
    /** A project's orchestrator chat, created the first time. */
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hubs:open",
      tag: WS_METHODS.hubsOpen,
    }),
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
    documents,
    writeDocument: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hubs:write-document",
      tag: WS_METHODS.hubsWriteDocument,
      onSuccess: ({ environmentId, input: { coordinatorThreadId, change } }, registry) =>
        Effect.sync(() => {
          const refresh = (read: HubDocumentAction) =>
            registry.refresh(
              documents({ environmentId, input: { coordinatorThreadId, change: read } }),
            );
          refresh({ action: "list" });
          if (change.action === "write") {
            refresh({ action: "history", document: change.document });
          }
        }),
    }),
  };
}
