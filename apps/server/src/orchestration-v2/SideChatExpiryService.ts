import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { storageCleanupActivityAt } from "../storageCleanup.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveSubagentShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

/**
 * The idle side chat to archive now, or null. Archiving, not deleting, keeps the expiry reversible:
 * an expired side chat is restored from the archive like any other thread.
 */
export function expiredSideChatActivityAt(
  thread: OrchestrationV2ThreadShell,
  nowMs: number,
  expiryMinutes: number,
): number | null {
  if (thread.lineage.sideChat !== true) return null;
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (isLiveSubagentShell(thread)) return null;
  const activityAt = storageCleanupActivityAt(thread);
  return nowMs - activityAt >= expiryMinutes * 60_000 ? activityAt : null;
}

const sweep = Effect.fn("SideChatExpiryService.sweep")(function* () {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const expiryMinutes = settings.sideChatIdleExpiryMinutes;
  if (expiryMinutes === null) return 0;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const candidates = (yield* projections.listActiveThreads()).filter(
    (thread) => thread.lineage.sideChat === true,
  );
  let archived = 0;
  for (const candidate of candidates) {
    const shell = yield* projections.getThreadShell(candidate.id);
    if (shell === null) continue;
    const activityAt = expiredSideChatActivityAt(shell, nowMs, expiryMinutes);
    if (activityAt === null) continue;
    const dispatched = yield* orchestrator
      .dispatch({
        type: "thread.archive",
        // One archive per idle stretch; new activity after an unarchive earns another.
        commandId: CommandId.make(`server:side-chat-expiry:${shell.id}:${activityAt}`),
        threadId: shell.id,
      })
      .pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("side chat expiry skipped", { threadId: shell.id, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (dispatched) archived += 1;
  }
  return archived;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const context = yield* Effect.context<
      | ServerSettings.ServerSettingsService
      | ProjectionStore.ProjectionStoreV2
      | Orchestrator.OrchestratorV2
    >();
    yield* forkParked(
      sweep().pipe(
        Effect.provideContext(context),
        Effect.catch((cause) => Effect.logWarning("side chat expiry sweep failed", { cause })),
        Effect.repeat(Schedule.spaced("5 minutes")),
        Effect.asVoid,
      ),
    );
  }),
);
