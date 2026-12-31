import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorList } from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createWorkDependenciesAtom,
  arrangeOrchestrators,
  orchestratorsFromThreads,
  orchestratorWork,
  EMPTY_ORCHESTRATOR_ARRANGEMENT,
  projectStandingKey,
  projectStandings,
} from "../orchestratorPresentation.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { OlderSettled } from "./olderSettledThreads.ts";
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
    readonly olderSettledAtom: (environmentId: EnvironmentId) => Atom.Atom<OlderSettled | null>;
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
        (result.value.global?.threadId === threadId ||
          result.value.orchestrators.some((orchestrator) => orchestrator.threadId === threadId))
      );
    });
  });
  const context = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestrators:context",
    tag: WS_METHODS.orchestratorsContext,
    // Agents edit the folder directly, so the list says when it last changed.
    refreshTrigger: ({ environmentId, input }) =>
      Atom.make((get) => {
        const list = Option.getOrUndefined(
          AsyncResult.value(get(live({ environmentId, input: {} }))),
        );
        return list?.global?.threadId === input.orchestratorThreadId
          ? list.global.contextUpdatedAt
          : list?.orchestrators.find(({ threadId }) => threadId === input.orchestratorThreadId)
              ?.contextUpdatedAt;
      }),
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

  const visibleThreads = Atom.make((get) => {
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
    return threads;
  });
  const olderUserMessageTimesAtom = Atom.make((get): ReadonlyMap<string, string> => {
    const times = new Map<string, string>();
    for (const environmentId of get(options.environmentIdsAtom)) {
      for (const [projectId, at] of get(options.olderSettledAtom(environmentId))
        ?.userMessageTimes ?? []) {
        times.set(projectStandingKey({ environmentId, projectId }), at);
      }
    }
    return times;
  }).pipe(Atom.withLabel("environment-older-user-message-times"));
  const projectStandingsAtom = Atom.make((get) =>
    projectStandings(
      get(visibleThreads),
      get(arrangementAtom).ownerByThreadKey,
      get(olderUserMessageTimesAtom),
    ),
  ).pipe(Atom.withLabel("environment-project-standings"));

  const workDependenciesAtom = Atom.family((environmentId: EnvironmentId) =>
    createWorkDependenciesAtom(environmentId, visibleThreads, arrangementAtom),
  );

  const work = Atom.family((canWrite: boolean) =>
    Atom.family((key: string) => {
      const { environmentId, threadId } = parseThreadKey(key);
      return Atom.make((get) => {
        const all = get(arrangementAtom);
        const global = all.globalByEnvironmentId.get(environmentId);
        const host =
          global?.threadId === threadId
            ? global
            : all.orchestrators.find(
                (entry) => entry.environmentId === environmentId && entry.threadId === threadId,
              );
        if (!host) return [];
        return orchestratorWork(host, get(visibleThreads), all, canWrite);
      });
    }),
  );

  return {
    arrangementAtom,
    workDependenciesAtom,
    listPendingAtom,
    workAtom: (ref: ScopedThreadRef, canWriteSourceControl: boolean) =>
      work(canWriteSourceControl)(threadKey(ref)),
    projectTasks: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestrators:project-tasks",
      tag: WS_METHODS.orchestratorsProjectTasks,
      staleTimeMs: 0,
      // Search and pagination stay on the server. Only changes affecting a task row refresh the visible page.
      refreshTrigger: ({ environmentId, input: { projectId } }) =>
        Atom.make((get) => {
          const leads = get(arrangementAtom);
          const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
          const lead = leads.orchestrators.find(
            (entry) => entry.environmentId === environmentId && entry.projectId === projectId,
          );
          const global = leads.globalByEnvironmentId.get(environmentId);
          // These quiet shells keep their identity through streaming ticks and recorded opens.
          const members = get(visibleThreads).filter(
            (chat) =>
              chat.environmentId === environmentId &&
              (chat.projectId === projectId ||
                leads.ownerByThreadKey.get(threadKey({ environmentId, threadId: chat.id }))
                  ?.projectId === projectId),
          );
          const snoozed = members.filter(
            ({ snoozedUntil }) => snoozedUntil && Date.parse(snoozedUntil) > now,
          ).length;
          const signal = [lead, global, snoozed, ...members];
          const previous = Option.getOrNull(get.self<typeof signal>());
          return previous && arrayElementsEqual(previous, signal) ? previous : signal;
        }),
    }),
    /** Global Work. Absent on older servers, where the query fails and callers show live rows. */
    workOverview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestrators:work-overview",
      tag: WS_METHODS.orchestratorsWorkOverview,
      staleTimeMs: 0,
      refreshTrigger: ({ environmentId }) =>
        Atom.make((get) => {
          const arrangement = get(arrangementAtom);
          const leads = arrangement.orchestrators.filter(
            (entry) => entry.environmentId === environmentId,
          );
          const global = arrangement.globalByEnvironmentId.get(environmentId);
          const members = get(visibleThreads).filter(
            (chat) => chat.environmentId === environmentId,
          );
          const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
          const snoozed = members.filter(
            ({ snoozedUntil }) => snoozedUntil && Date.parse(snoozedUntil) > now,
          ).length;
          const signal = [snoozed, global, ...leads, ...members];
          const previous = Option.getOrNull(get.self<typeof signal>());
          return previous && arrayElementsEqual(previous, signal) ? previous : signal;
        }),
    }),
    history: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestrators:history",
      tag: WS_METHODS.orchestratorsHistory,
      staleTimeMs: 0,
    }),
    isListedOrchestratorAtom: (ref: ScopedThreadRef) => listedOrchestrator(threadKey(ref)),
    projectStandingsAtom,
    olderUserMessageTimesAtom,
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
