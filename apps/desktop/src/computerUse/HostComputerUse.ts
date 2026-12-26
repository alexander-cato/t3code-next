import type {
  HostComputerUseAction,
  HostComputerUseAuditEntry,
  HostComputerUseBridge,
  HostComputerUseGrant,
  HostComputerUsePermissions,
  HostComputerUsePreview,
  HostComputerUseSession,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";

import * as DateTime from "effect/DateTime";

import {
  agentInstructions,
  type AgentSocket,
  type AgentSocketInput,
} from "./HostComputerUseAgent.ts";

export type NativeTarget = HostComputerUseTarget & { readonly launchedAt: number };

interface Dependencies {
  readonly available: boolean;
  readonly permissions: () => Promise<HostComputerUsePermissions>;
  readonly listTargets: () => Promise<ReadonlyArray<NativeTarget>>;
  readonly approve: (target: HostComputerUseTarget, signal: AbortSignal) => Promise<boolean>;
  readonly registerStop: (stop: () => void) => (() => void) | null;
  readonly act: (
    target: NativeTarget,
    action: HostComputerUseAction,
    signal: AbortSignal,
    focus: boolean,
  ) => Promise<void>;
  readonly preview: (target: NativeTarget, signal: AbortSignal) => Promise<HostComputerUsePreview>;
  readonly appendAudit: (entry: HostComputerUseAuditEntry) => Promise<void>;
  /** Asks the user, natively, before an agent may use the session. */
  readonly approveAgent?: (
    target: NativeTarget,
    audience:
      | { readonly kind: "instructions" }
      | { readonly kind: "thread"; readonly title: string },
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly openAgentSocket?: (input: AgentSocketInput) => Promise<AgentSocket>;
  /** The grant as the local server reads it, and the bearer that server will present. */
  readonly sealGrant?: (
    grant: HostComputerUseGrant,
  ) => Promise<{ readonly text: string; readonly token: string }>;
  /** Replaces the sealed grant the local server reads; null removes it. */
  readonly writeGrant?: (sealed: string | null) => Promise<void>;
  /** Settles once the window is closed or its app quits. */
  readonly windowClosed: (target: NativeTarget, signal: AbortSignal) => Promise<void>;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly readAudit: HostComputerUseBridge["audit"];
  readonly openPermissions: HostComputerUseBridge["openPermissions"];
  readonly now: () => number;
  readonly id: () => string;
  readonly expireAfter: (milliseconds: number, stop: () => void) => () => void;
}

const SESSION_DURATION_MS = 5 * 60 * 1000;
const PREVIEW_INTERVAL_MS = 750;

interface ActiveSession {
  readonly session: HostComputerUseSession;
  readonly target: NativeTarget;
  readonly deadline: number;
  readonly abort: AbortController;
  readonly unregister: () => void;
  readonly cancelExpiration: () => void;
  queue: Promise<unknown>;
  sharing: boolean;
  agentSocket: AgentSocket | null;
  instructionsShared: boolean;
  share: {
    readonly threadId: string;
    readonly token: string;
    readonly abort: AbortController;
  } | null;
  lastPreviewAt: number;
}

export function createHostComputerUse(deps: Dependencies): HostComputerUseBridge {
  let enabled = false;
  let pending: AbortController | null = null;
  let active: ActiveSession | null = null;

  const audit = (
    session: HostComputerUseSession,
    operation: HostComputerUseAuditEntry["operation"],
    outcome: HostComputerUseAuditEntry["outcome"],
  ) =>
    deps.appendAudit({
      at: DateTime.formatIso(DateTime.makeUnsafe(deps.now())),
      sessionId: session.id,
      bundleId: session.target.bundleId,
      windowId: session.target.windowId,
      operation,
      outcome,
    });

  const revokeShare = async (current: ActiveSession) => {
    const { share } = current;
    if (share === null) return;
    current.share = null;
    share.abort.abort();
    // The bearer is already dead, so a file that cannot be removed grants nothing.
    await deps.writeGrant?.(null).catch(() => undefined);
  };

  const stop = async () => {
    pending?.abort();
    const previous = active;
    if (!previous) return;
    active = null;
    previous.abort.abort();
    previous.cancelExpiration();
    previous.unregister();
    await revokeShare(previous);
    await audit(previous.session, "stop", "stopped");
  };

  const emergencyStop = () => {
    // Revocation precedes the audit write, so stopping also works when the disk is unavailable.
    void stop().catch(() => undefined);
  };

  const getState: HostComputerUseBridge["getState"] = async () => {
    const permissions = await deps.permissions();
    if (
      active &&
      (deps.now() >= active.deadline || !permissions.accessibility || !permissions.screenRecording)
    ) {
      await stop();
    }
    const session =
      active === null
        ? null
        : active.share === null
          ? active.session
          : { ...active.session, threadId: active.share.threadId };
    return { available: deps.available, enabled, permissions, session };
  };

  const requireEnabledPermissions = async () => {
    if (!deps.available || !enabled) throw new Error("Host computer use is off.");
    const permissions = await deps.permissions();
    if (!permissions.accessibility || !permissions.screenRecording) {
      await stop();
      throw new Error("Allow Accessibility and Screen Recording in System Settings.");
    }
  };

  const run = async <A>(
    sessionId: string,
    operation: Exclude<HostComputerUseAuditEntry["operation"], "start" | "stop">,
    perform: (target: NativeTarget, signal: AbortSignal) => Promise<A>,
    agent?: { readonly authorization: string; readonly signal: AbortSignal },
  ): Promise<A> => {
    const current = active;
    if (!current || current.session.id !== sessionId) {
      throw new Error("The host computer use session has ended.");
    }
    if (current.sharing) throw new Error("A host computer use operation is already in progress.");
    const byInstructions = agent?.authorization === "Bearer " + current.agentSocket?.token;
    const share = agent === undefined || byInstructions ? null : current.share;
    const signal = AbortSignal.any([
      current.abort.signal,
      ...(agent === undefined ? [] : [agent.signal]),
      ...(share === null ? [] : [share.abort.signal]),
    ]);
    const verify = () => {
      if (active !== current || deps.now() >= current.deadline) {
        throw new Error("The host computer use session has ended.");
      }
      if (agent?.signal.aborted) throw new Error("The agent stopped waiting for this operation.");
      // A thread's queued work must not run once its share ends or moves to another thread.
      if (
        agent !== undefined &&
        !byInstructions &&
        (share === null ||
          current.share !== share ||
          agent.authorization !== "Bearer " + share.token)
      ) {
        throw new Error("This session is no longer shared with this thread.");
      }
    };
    // The live view and an agent share one window, so their operations take turns.
    const previous = current.queue;
    const turn = Promise.withResolvers<void>();
    current.queue = turn.promise;
    try {
      await previous.catch(() => undefined);
      verify();
      const wait = current.lastPreviewAt + PREVIEW_INTERVAL_MS - deps.now();
      if (operation === "preview" && wait > 0) await deps.sleep(wait);
      verify();
      await requireEnabledPermissions();
      verify();
      await audit(current.session, operation, "attempted");
      verify();
      if (operation === "preview") current.lastPreviewAt = deps.now();
      let result: A;
      try {
        result = await perform(current.target, signal);
      } catch (error) {
        await audit(current.session, operation, "failed");
        throw error;
      }
      await audit(current.session, operation, "completed");
      verify();
      return result;
    } finally {
      turn.resolve();
    }
  };

  const act = (
    sessionId: string,
    action: HostComputerUseAction,
    focus: boolean,
    agent?: Parameters<typeof run>[3],
  ) =>
    run(sessionId, action.kind, (target, signal) => deps.act(target, action, signal, focus), agent);

  const stopSharing = async (current: ActiveSession) => {
    if (current.share === null) return;
    await revokeShare(current);
    await audit(current.session, "agent-access", "stopped");
  };

  const shareAgentSocket = async (
    sessionId: string,
    audience: Parameters<NonNullable<Dependencies["approveAgent"]>>[1],
    // Runs under the same lock as the approval, so handoffs never interleave.
    publish?: (socket: AgentSocket) => Promise<boolean>,
  ): Promise<AgentSocket | null> => {
    const current = active;
    const { approveAgent, openAgentSocket } = deps;
    if (
      !approveAgent ||
      !openAgentSocket ||
      !current ||
      current.session.id !== sessionId ||
      deps.now() >= current.deadline
    ) {
      throw new Error("The host computer use session has ended.");
    }
    if (current.sharing) throw new Error("A host computer use operation is already in progress.");
    // Copied instructions were already approved for anyone holding them; each thread asks again.
    if (audience.kind === "instructions" && current.instructionsShared && current.agentSocket) {
      return current.agentSocket;
    }
    current.sharing = true;
    try {
      await requireEnabledPermissions();
      current.abort.signal.throwIfAborted();
      await audit(current.session, "agent-access", "attempted");
      current.abort.signal.throwIfAborted();
      const approved = await approveAgent(current.target, audience, current.abort.signal);
      await audit(current.session, "agent-access", approved ? "approved" : "denied");
      current.abort.signal.throwIfAborted();
      if (!approved) return null;
      current.agentSocket ??= await openAgentSocket({
        signal: current.abort.signal,
        accepts: (authorization) =>
          current.share !== null && authorization === "Bearer " + current.share.token,
        act: (action, agent) => act(sessionId, action, false, agent),
        preview: (agent) => run(sessionId, "preview", deps.preview, agent),
        revoke: () => stopSharing(current),
      });
      if (audience.kind === "instructions") current.instructionsShared = true;
      if (publish && !(await publish(current.agentSocket))) return null;
      return current.agentSocket;
    } catch (error) {
      await stop();
      throw error;
    } finally {
      current.sharing = false;
    }
  };

  const service: HostComputerUseBridge = {
    getState,
    async setEnabled(next) {
      if (next && !deps.available) throw new Error("Host computer use is unavailable on this Mac.");
      enabled = next;
      if (!next) await stop();
      return getState();
    },
    async listTargets() {
      await requireEnabledPermissions();
      const targets = await deps.listTargets();
      if (!enabled) return [];
      return targets.map(({ launchedAt: _, ...target }) => target);
    },
    async start(requested) {
      if (active || pending) throw new Error("Stop the current host computer use session first.");
      const approval = new AbortController();
      pending = approval;
      try {
        await requireEnabledPermissions();
        const targets = await deps.listTargets();
        const target = targets.find(
          (candidate) =>
            candidate.pid === requested.pid &&
            candidate.windowId === requested.windowId &&
            candidate.bundleId === requested.bundleId &&
            candidate.title === requested.title,
        );
        if (!target) throw new Error("The selected app window is no longer available.");
        approval.signal.throwIfAborted();
        const { launchedAt: _, ...visibleTarget } = target;
        const id = deps.id();
        const approved = await deps.approve(visibleTarget, approval.signal);
        const deadline = deps.now() + SESSION_DURATION_MS;
        const session = {
          id,
          target: visibleTarget,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(deadline)),
        };
        if (!approved || approval.signal.aborted) {
          await audit(session, "start", "denied");
          return null;
        }
        await audit(session, "start", "approved");
        await requireEnabledPermissions();
        approval.signal.throwIfAborted();
        const unregister = deps.registerStop(emergencyStop);
        if (!unregister) {
          await audit(session, "start", "failed");
          throw new Error("The emergency stop shortcut is unavailable.");
        }
        const cancelExpiration = deps.expireAfter(SESSION_DURATION_MS, emergencyStop);
        const started: ActiveSession = {
          session,
          target,
          deadline,
          abort: new AbortController(),
          unregister,
          cancelExpiration,
          queue: Promise.resolve(),
          sharing: false,
          agentSocket: null,
          instructionsShared: false,
          share: null,
          lastPreviewAt: -Infinity,
        };
        active = started;
        // An app can show a closed window again with new content, so closing it ends the session.
        // A watcher that fails ends it too: nothing would notice the window closing.
        void deps
          .windowClosed(target, started.abort.signal)
          .catch(() => undefined)
          .then(() => (active === started ? stop() : undefined))
          .catch(() => undefined);
        return session;
      } finally {
        pending = null;
      }
    },
    act: ({ sessionId, action }) => act(sessionId, action, true),
    preview: (sessionId) => run(sessionId, "preview", deps.preview),
    stop,
    async agentInstructions(sessionId) {
      const socket = await shareAgentSocket(sessionId, { kind: "instructions" });
      return socket ? agentInstructions(socket) : null;
    },
    async shareWithThread({ sessionId, threadId, threadTitle }) {
      const current = active;
      if (current?.session.id === sessionId && current.share?.threadId === threadId) return true;
      const { writeGrant, sealGrant } = deps;
      if (!current) throw new Error("The host computer use session has ended.");
      if (!writeGrant || !sealGrant) return false;
      const publish = async (socket: AgentSocket) => {
        // Cut off the previous thread and let its admitted work drain before publishing.
        await revokeShare(current);
        await current.queue.catch(() => undefined);
        const { text, token } = await sealGrant({
          shareId: deps.id(),
          threadId,
          socketPath: socket.path,
          expiresAt: current.session.expiresAt,
          target: {
            name: current.target.name,
            bundleId: current.target.bundleId,
            title: current.target.title,
          },
        });
        if (active !== current) return false;
        const share = { threadId, token, abort: new AbortController() };
        current.share = share;
        await writeGrant(text);
        if (active === current && current.share === share) return true;
        await writeGrant(null);
        return false;
      };
      const socket = await shareAgentSocket(
        sessionId,
        { kind: "thread", title: threadTitle },
        publish,
      );
      return socket !== null;
    },
    async stopSharing(sessionId) {
      if (active?.session.id === sessionId) await stopSharing(active);
    },
    audit: deps.readAudit,
    openPermissions: deps.openPermissions,
  };
  return service;
}
