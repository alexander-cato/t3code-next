import * as DateTime from "effect/DateTime";
import type {
  HostComputerUseAction,
  HostComputerUseAuditEntry,
  HostComputerUseBridge,
  HostComputerUsePermissions,
  HostComputerUsePreview,
  HostComputerUseSession,
  HostComputerUseTarget,
} from "@t3tools/contracts";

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
  readonly shareWithAgent?: (
    target: NativeTarget,
    signal: AbortSignal,
    act: (action: HostComputerUseAction) => Promise<void>,
    preview: () => Promise<HostComputerUsePreview>,
  ) => Promise<string | null>;
  readonly readAudit: HostComputerUseBridge["audit"];
  readonly openPermissions: HostComputerUseBridge["openPermissions"];
  readonly now: () => number;
  readonly id: () => string;
  readonly expireAfter: (milliseconds: number, stop: () => void) => () => void;
}

const SESSION_DURATION_MS = 5 * 60 * 1000;
const PREVIEW_INTERVAL_MS = 750;

export function createHostComputerUse(deps: Dependencies): HostComputerUseBridge {
  let enabled = false;
  let pending: AbortController | null = null;
  let active: {
    readonly session: HostComputerUseSession;
    readonly target: NativeTarget;
    readonly deadline: number;
    readonly abort: AbortController;
    readonly unregister: () => void;
    readonly cancelExpiration: () => void;
    running: boolean;
    sharing: boolean;
    agentInstructions: string | null;
    lastPreviewAt: number;
  } | null = null;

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

  const stop = async () => {
    pending?.abort();
    const previous = active;
    if (!previous) return;
    active = null;
    previous.abort.abort();
    previous.cancelExpiration();
    previous.unregister();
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
    return { available: deps.available, enabled, permissions, session: active?.session ?? null };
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
  ): Promise<A> => {
    const current = active;
    if (!current || current.session.id !== sessionId) {
      throw new Error("The host computer use session has ended.");
    }
    if (current.running || current.sharing)
      throw new Error("A host computer use operation is already in progress.");
    if (operation === "preview" && deps.now() - current.lastPreviewAt < PREVIEW_INTERVAL_MS) {
      throw new Error("Wait before requesting another preview.");
    }
    const verify = () => {
      if (active !== current || deps.now() >= current.deadline) {
        throw new Error("The host computer use session has ended.");
      }
    };
    current.running = true;
    try {
      verify();
      await requireEnabledPermissions();
      verify();
      await audit(current.session, operation, "attempted");
      verify();
      if (operation === "preview") current.lastPreviewAt = deps.now();
      let result: A;
      try {
        result = await perform(current.target, current.abort.signal);
      } catch (error) {
        await audit(current.session, operation, "failed");
        throw error;
      }
      await audit(current.session, operation, "completed");
      verify();
      return result;
    } finally {
      current.running = false;
    }
  };

  const act = (sessionId: string, action: HostComputerUseAction, focus: boolean) =>
    run(sessionId, action.kind, (target, signal) => deps.act(target, action, signal, focus));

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
        active = {
          session,
          target,
          deadline,
          abort: new AbortController(),
          unregister,
          cancelExpiration,
          running: false,
          sharing: false,
          agentInstructions: null,
          lastPreviewAt: -Infinity,
        };
        return session;
      } finally {
        pending = null;
      }
    },
    act: ({ sessionId, action }) => act(sessionId, action, true),
    preview: (sessionId) => run(sessionId, "preview", deps.preview),
    stop,
    async agentInstructions(sessionId) {
      const current = active;
      const share = deps.shareWithAgent;
      if (
        !share ||
        !current ||
        current.session.id !== sessionId ||
        deps.now() >= current.deadline
      ) {
        throw new Error("The host computer use session has ended.");
      }
      if (current.running || current.sharing) {
        throw new Error("A host computer use operation is already in progress.");
      }
      if (current.agentInstructions) return current.agentInstructions;
      current.sharing = true;
      try {
        await requireEnabledPermissions();
        current.abort.signal.throwIfAborted();
        await audit(current.session, "agent-access", "attempted");
        current.abort.signal.throwIfAborted();
        const instructions = await share(
          current.target,
          current.abort.signal,
          (action) => act(sessionId, action, false),
          () => service.preview(sessionId),
        );
        await audit(current.session, "agent-access", instructions ? "approved" : "denied");
        current.abort.signal.throwIfAborted();
        current.agentInstructions = instructions;
        return instructions;
      } catch (error) {
        await stop();
        throw error;
      } finally {
        current.sharing = false;
      }
    },
    audit: deps.readAudit,
    openPermissions: deps.openPermissions,
  };
  return service;
}
