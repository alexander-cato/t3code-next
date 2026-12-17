import {
  type EnvironmentId,
  type OrchestratorList,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  arrangeOrchestrators,
  orchestratorsFromThreads,
  EMPTY_ORCHESTRATOR_ARRANGEMENT,
  projectStandings,
} from "../orchestratorPresentation.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** A longer timeout would fire at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function createOrchestratorEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    /** Environments whose server has the `orchestrators` capability, connected or not. */
    readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
    readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
    readonly delegatedUnderParentAtom: Atom.Atom<ReadonlySet<string>>;
  },
) {
  const live = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:orchestrators:list",
    tag: WS_METHODS.orchestratorsSubscribe,
  });
  const listPendingAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => AsyncResult.isInitial(get(live({ environmentId, input: {} })))),
  );
  const listedOrchestrator = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const result = get(live({ environmentId, input: {} }));
      return (
        AsyncResult.isSuccess(result) &&
        result.value.orchestrators.some((orchestrator) => orchestrator.threadId === threadId)
      );
    });
  });
  const context = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestrators:context",
    tag: WS_METHODS.orchestratorsContext,
    // Agents edit the folder directly, so the list says when it last changed.
    refreshTrigger: ({ environmentId, input }) =>
      Atom.make(
        (get) =>
          Option.getOrUndefined(
            AsyncResult.value(get(live({ environmentId, input: {} }))),
          )?.orchestrators.find(({ threadId }) => threadId === input.orchestratorThreadId)
            ?.contextUpdatedAt,
      ),
  });
  const readFile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestrators:read-file",
    tag: WS_METHODS.orchestratorsReadFile,
    staleTimeMs: 0,
  });

  let previous: ReadonlyArray<readonly [EnvironmentId, OrchestratorList]> = [];
  let arrangement = EMPTY_ORCHESTRATOR_ARRANGEMENT;
  /** Every environment's orchestrators, and which chats navigation lists under them. */
  const arrangementAtom = Atom.make((get) => {
    const lists = get(options.environmentIdsAtom).flatMap((environmentId) => {
      const list = Option.getOrUndefined(
        AsyncResult.value(get(live({ environmentId, input: {} }))),
      );
      return [
        [
          environmentId,
          list ?? orchestratorsFromThreads(get(options.threadShellsAtom), environmentId),
        ] as const,
      ];
    });
    if (
      lists.length === previous.length &&
      lists.every(([id, list], i) => previous[i]?.[0] === id && previous[i]?.[1] === list)
    ) {
      return arrangement;
    }
    previous = lists;
    arrangement = arrangeOrchestrators(lists);
    return arrangement;
  }).pipe(Atom.withLabel("environment-orchestrator-arrangement"));

  /** Where every project stands, by `projectStandingKey`. */
  const projectStandingsAtom = Atom.make((get) => {
    const underParent = get(options.delegatedUnderParentAtom);
    const threads = get(options.threadShellsAtom).filter(
      ({ environmentId, id }) => !underParent.has(threadKey({ environmentId, threadId: id })),
    );
    // Nothing is sent when a snooze runs out, and its chat counts again from then on.
    const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
    const wakeAt = threads.reduce((next, { snoozedUntil }) => {
      const at = snoozedUntil === null ? Number.NaN : Date.parse(snoozedUntil);
      return at > now && at < next ? at : next;
    }, Infinity);
    if (wakeAt < Infinity) {
      get.addFinalizer(
        Effect.runCallback(
          Effect.sleep(Math.min(wakeAt - now, MAX_TIMEOUT_MS)).pipe(
            Effect.andThen(Effect.sync(() => get.refreshSelf())),
          ),
        ),
      );
    }
    return projectStandings(threads, get(arrangementAtom).ownerByThreadKey);
  }).pipe(Atom.withLabel("environment-project-standings"));

  return {
    arrangementAtom,
    listPendingAtom,
    isListedOrchestratorAtom: (ref: ScopedThreadRef) => listedOrchestrator(threadKey(ref)),
    projectStandingsAtom,
    /** The project's orchestrator chat. No agent runs until it gets a message. */
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestrators:open",
      tag: WS_METHODS.orchestratorsOpen,
    }),
    brief: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestrators:brief",
      tag: WS_METHODS.orchestratorsBrief,
      // The server keeps writing while anyone is subscribed.
      idleTtlMs: 10_000,
    }),
    setAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestrators:set-agent",
      tag: WS_METHODS.orchestratorsSetAgent,
    }),
    setAgentLimit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestrators:set-agent-limit",
      tag: WS_METHODS.orchestratorsSetAgentLimit,
    }),
    context,
    readFile,
    writeFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestrators:write-file",
      tag: WS_METHODS.orchestratorsWriteFile,
      onSuccess: ({ environmentId, input: { orchestratorThreadId, path } }, registry) =>
        Effect.sync(() => {
          registry.refresh(context({ environmentId, input: { orchestratorThreadId } }));
          registry.refresh(readFile({ environmentId, input: { orchestratorThreadId, path } }));
        }),
    }),
  };
}
