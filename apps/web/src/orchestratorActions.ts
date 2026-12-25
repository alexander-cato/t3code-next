import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react";

import {
  canBeOrchestratorAgent,
  type OrchestratorMenuState,
} from "./components/threadOrchestratorMenu.logic";
import { stackedThreadToast, toastManager } from "./components/ui/toast";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProject, readThreadShell } from "./state/entities";
import {
  orchestratorEnvironment,
  readOrchestratorArrangement,
  readOrchestratorsSupported,
} from "./state/orchestrators";

async function failureToast(message: string, error: unknown): Promise<void> {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(message),
      description:
        (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
        m(msg("An error occurred.")),
    }),
  );
}

const opening = new Map<string, Promise<ScopedThreadRef | null>>();

/** An orchestrator chat, created the first time. Null once a failure was shown. */
export function ensureOrchestrator(
  projectRef: ScopedProjectRef,
  scope: "project" | "global" = "project",
): Promise<ScopedThreadRef | null> {
  const { environmentId, projectId } = projectRef;
  const { orchestrators, globalByEnvironmentId } = readOrchestratorArrangement();
  const global = scope === "global";
  const key = JSON.stringify([scope, environmentId, global ? null : projectId]);
  const existing = global
    ? globalByEnvironmentId.get(environmentId)
    : orchestrators.find(
        (owner) => owner.environmentId === environmentId && owner.projectId === projectId,
      );
  if (existing) return Promise.resolve(scopeThreadRef(environmentId, existing.threadId));
  if (global && existing === undefined) return Promise.resolve(null);
  const pending = opening.get(key);
  if (pending) return pending;
  const open = runAtomCommand(
    appAtomRegistry,
    orchestratorEnvironment.open,
    { environmentId, input: { projectId, ...(global ? { global: true } : {}) } },
    { label: "open orchestrator", reportFailure: false },
  ).then((result) => {
    opening.delete(key);
    if (result._tag === "Success") return scopeThreadRef(environmentId, result.value.threadId);
    if (!isAtomCommandInterrupted(result)) {
      void failureToast(msg("Could not open the orchestrator"), squashAtomCommandFailure(result));
    }
    return null;
  });
  opening.set(key, open);
  return open;
}

/** What the thread menu offers for these chats, or null when one of them cannot be an agent. */
export function readOrchestratorMenu(
  refs: ReadonlyArray<ScopedThreadRef>,
): OrchestratorMenuState | null {
  const { ownerByThreadKey } = readOrchestratorArrangement();
  let canAdd = false;
  let canRemove = false;
  for (const ref of refs) {
    const thread = readThreadShell(ref);
    if (
      thread === null ||
      !canBeOrchestratorAgent(thread) ||
      !readOrchestratorsSupported(ref.environmentId)
    ) {
      return null;
    }
    if (ownerByThreadKey.has(threadKey(ref))) canRemove = true;
    else if (readProject(scopeProjectRef(ref.environmentId, thread.projectId))?.isScratch !== true)
      canAdd = true;
  }
  return { canAdd, canRemove };
}

/** Sets the orchestrator each chat works for; null removes it from its own. */
export async function setOrchestratorAgents(
  agents: ReadonlyArray<{
    readonly ref: ScopedThreadRef;
    readonly orchestratorThreadId: ThreadId | null;
    readonly queuedOnly?: true;
  }>,
): Promise<void> {
  const results = await Promise.all(
    agents.map(async ({ ref: { environmentId, threadId }, orchestratorThreadId, queuedOnly }) => ({
      orchestratorThreadId,
      result: await runAtomCommand(
        appAtomRegistry,
        orchestratorEnvironment.setAgent,
        {
          environmentId,
          input: { threadId, orchestratorThreadId, ...(queuedOnly ? { queuedOnly } : {}) },
        },
        { label: "set orchestrator agent", reportFailure: false },
      ),
    })),
  );
  for (const { orchestratorThreadId, result } of results) {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) continue;
    void failureToast(
      orchestratorThreadId === null
        ? msg("Could not remove from orchestrator")
        : msg("Could not add to orchestrator"),
      squashAtomCommandFailure(result),
    );
    return;
  }
}

/** How many of the orchestrator's agents may work at once. */
export async function setOrchestratorAgentLimit(
  ref: ScopedThreadRef,
  agentLimit: number,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestratorEnvironment.setAgentLimit,
    { environmentId: ref.environmentId, input: { orchestratorThreadId: ref.threadId, agentLimit } },
    { label: "set orchestrator agent limit", reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    void failureToast(
      msg("Could not change how many agents work at once"),
      squashAtomCommandFailure(result),
    );
  }
}

async function addToProjectOrchestrators(refs: ReadonlyArray<ScopedThreadRef>): Promise<void> {
  const { ownerByThreadKey } = readOrchestratorArrangement();
  const agents = await Promise.all(
    refs.map(async (ref) => {
      const project = readThreadShell(ref)?.projectId;
      if (project === undefined || ownerByThreadKey.has(threadKey(ref))) return [];
      const orchestrator = await ensureOrchestrator(scopeProjectRef(ref.environmentId, project));
      return orchestrator ? [{ ref, orchestratorThreadId: orchestrator.threadId }] : [];
    }),
  );
  await setOrchestratorAgents(agents.flat());
}

/** Runs a menu choice from `buildOrchestratorMenuItems`; false when `id` is not one. */
export function runOrchestratorMenuAction(
  id: string,
  refs: ReadonlyArray<ScopedThreadRef>,
): boolean {
  if (id === "orchestrator-add") void addToProjectOrchestrators(refs);
  else if (id === "orchestrator-remove") {
    void setOrchestratorAgents(refs.map((ref) => ({ ref, orchestratorThreadId: null })));
  } else return false;
  return true;
}
