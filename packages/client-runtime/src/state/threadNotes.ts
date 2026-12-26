import type { ThreadNotesSubscribeInput } from "@t3tools/contracts/threadNotes";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** Thread notes, pinned messages and daily recaps, which live beside orchestration on the server. */
export function createThreadNotesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // Note saves for one thread go out in order, so a slow early save never lands after a later one.
  const noteScheduler = createAtomCommandScheduler();
  return {
    notes: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:thread-notes:live",
      tag: WS_METHODS.threadNotesSubscribe,
    }),
    readNotes: createEnvironmentCommand(runtime, {
      label: "environment-data:thread-notes:read",
      execute: (input: ThreadNotesSubscribeInput) =>
        subscribe(WS_METHODS.threadNotesSubscribe, input).pipe(
          Stream.runHead,
          Effect.flatMap((snapshot) => Effect.fromOption(snapshot)),
          Effect.timeout("10 seconds"),
        ),
    }),
    setBody: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-notes:set-body",
      tag: WS_METHODS.threadNotesSetBody,
      scheduler: noteScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    pin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-notes:pin",
      tag: WS_METHODS.threadNotesPin,
    }),
    unpin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-notes:unpin",
      tag: WS_METHODS.threadNotesUnpin,
    }),
    recaps: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:daily-recaps:live",
      tag: WS_METHODS.dailyRecapsSubscribe,
    }),
    saveRecap: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:daily-recaps:save",
      tag: WS_METHODS.dailyRecapsSave,
    }),
    deleteRecap: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:daily-recaps:delete",
      tag: WS_METHODS.dailyRecapsDelete,
    }),
  };
}
