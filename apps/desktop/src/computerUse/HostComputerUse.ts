import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { HOST_COMPUTER_USE_UNSHARED_MINUTES } from "@t3tools/contracts/hostComputerUse";
import type {
  HostComputerUseAction,
  HostComputerUseActOutcome,
  HostComputerUseAuditEntry,
  HostComputerUseBridge,
  HostComputerUseGrant,
  HostComputerUsePermissions,
  HostComputerUsePreview,
  HostComputerUseRegion,
  HostComputerUseSession,
  HostComputerUseShareResult,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";
import {
  agentInstructions,
  type AgentSocket,
  type AgentSocketInput,
} from "./HostComputerUseAgent.ts";
import type { WindowElementsHelper } from "./WindowElementsHelper.ts";

export type NativeTarget = HostComputerUseTarget & { readonly launchedAt: number };

/** Actions that need the window in front. The others go through the session's elements helper. */
export type FrontAction = Exclude<HostComputerUseAction, { readonly element: string }>;

/** The session a mentioned window would replace, as its approval names it. */
export interface ReplacedSession {
  readonly name: string;
  readonly threadTitle: string | null;
}

interface Dependencies {
  readonly available: boolean;
  readonly permissions: () => Promise<HostComputerUsePermissions>;
  /** Front to back. The first window of each app may carry the app's icon. */
  readonly listTargets: () => Promise<ReadonlyArray<NativeTarget & { readonly icon?: string }>>;
  readonly approveFocus: (target: HostComputerUseTarget, signal: AbortSignal) => Promise<boolean>;
  readonly approve: (target: HostComputerUseTarget, signal: AbortSignal) => Promise<boolean>;
  /** One question that covers starting a session and sharing it with the thread. */
  readonly approveMention?: (
    request: {
      readonly target: NativeTarget;
      readonly threadTitle: string;
      readonly replaces: ReplacedSession | null;
    },
    signal: AbortSignal,
  ) => Promise<"approved" | "declined" | "not-asked">;
  readonly sessionChanged?: (session: HostComputerUseSession | null) => void;
  readonly mentionId?: () => string;
  /** Calls back once the page that asks for sessions is gone, from now until the app quits. */
  readonly followPage: (gone: () => void) => void;
  readonly registerStop: (stop: () => void) => (() => void) | null;
  readonly act: (
    target: NativeTarget,
    action: FrontAction,
    signal: AbortSignal,
    focus: boolean,
  ) => Promise<void>;
  /** Reads the window's controls and acts on them in the background, until the signal aborts. */
  readonly openElements: (target: NativeTarget, lifetime: AbortSignal) => WindowElementsHelper;
  readonly preview: (
    target: NativeTarget,
    signal: AbortSignal,
    region?: HostComputerUseRegion,
  ) => Promise<HostComputerUsePreview>;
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
  /** Whether the screen is locked now, when nobody can see what an agent does. */
  readonly screenLocked: () => boolean;
  /** Calls back when the screen locks, until the returned function is called. */
  readonly onScreenLock: (locked: () => void) => () => void;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly readAudit: HostComputerUseBridge["audit"];
  readonly openPermissions: HostComputerUseBridge["openPermissions"];
  readonly now: () => number;
  readonly id: () => string;
  readonly expireAfter: (milliseconds: number, stop: () => void) => () => void;
}

const UNSHARED_DURATION_MS = HOST_COMPUTER_USE_UNSHARED_MINUTES * 60 * 1000;
const PREVIEW_INTERVAL_MS = 750;
const MAX_MENTIONS = 10_000;
const SCREEN_LOCKED =
  "The Mac's screen is locked, so the shared window can't be used until it is unlocked.";
const MAY_HAVE_HAPPENED =
  "This was stopped while it was under way, so it may have happened. Look before you try again.";
const LOOK_AGAIN =
  "That control's id no longer works, so nothing was done. Look again and use a control from the new list.";

/** The native helper found a permission missing. Asking again could miss it, as it may be back. */
export class MissingPermissionError extends Schema.TaggedError<MissingPermissionError>()(
  "MissingPermissionError",
  { message: Schema.String },
) {}
const isMissingPermission = Schema.is(MissingPermissionError);

const isSameWindow = (left: NativeTarget, right: NativeTarget) =>
  left.pid === right.pid &&
  left.windowId === right.windowId &&
  left.bundleId === right.bundleId &&
  left.launchedAt === right.launchedAt;

interface ActiveSession {
  readonly id: string;
  readonly target: NativeTarget;
  /** When the session ends unless a thread has it by then; null while one does. */
  limit: { readonly deadline: number; readonly cancel: () => void } | null;
  readonly abort: AbortController;
  readonly unregister: () => void;
  queue: Promise<unknown>;
  sharing: boolean;
  agentSocket: AgentSocket | null;
  instructions: {
    readonly token: string;
    readonly deadline: number;
    readonly abort: AbortController;
    readonly cancel: () => void;
  } | null;
  /** The mention whose approval started this session. */
  readonly mentionId: string | null;
  share: {
    readonly threadId: string;
    readonly threadTitle: string;
    readonly token: string;
    readonly abort: AbortController;
  } | null;
  lastPreviewAt: number;
  pointer: { x: number; y: number; until: number } | null;
  readonly elements: WindowElementsHelper;
  /** Whose look the helper's control ids come from. Nobody else can use them. */
  elementsReader: string | null;
  readonly stopWatchingLock: () => void;
}

export function createHostComputerUse(deps: Dependencies): HostComputerUseBridge {
  let enabled = false;
  let pending: AbortController | null = null;
  let active: ActiveSession | null = null;
  // Kept here and never in the renderer's draft or a message: an id alone names no window.
  const mentions = new Map<string, NativeTarget>();
  /** Mentions whose approval began a session, kept until their message is sent or given up. */
  const unsent = new Map<string, NativeTarget>();

  const visible = ({ launchedAt: _, ...target }: NativeTarget): HostComputerUseTarget => target;

  const currentSession = (): HostComputerUseSession | null =>
    active === null
      ? null
      : {
          id: active.id,
          targets: [visible(active.target)],
          ...(active.limit === null
            ? {}
            : { expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.limit.deadline)) }),
          ...(active.share === null ? {} : { threadId: active.share.threadId }),
        };
  const announce = () => deps.sessionChanged?.(currentSession());

  /** Every way of finding a permission missing ends the session, so giving it back revives none. */
  const readPermissions = async () => {
    const permissions = await deps.permissions();
    const granted = permissions.accessibility && permissions.screenRecording;
    if (!granted) await stop();
    return { permissions, granted };
  };
  const endOnMissingPermission = async <A>(work: Promise<A>): Promise<A> => {
    try {
      return await work;
    } catch (error) {
      if (isMissingPermission(error)) await stop();
      throw error;
    }
  };
  const listTargets = () => endOnMissingPermission(deps.listTargets());

  const discover = async (): Promise<ReadonlyArray<NativeTarget>> =>
    (await listTargets()).map(({ icon: _, ...target }) => target);

  const audit = (
    { id, target }: Pick<ActiveSession, "id" | "target">,
    operation: HostComputerUseAuditEntry["operation"],
    outcome: HostComputerUseAuditEntry["outcome"],
  ) =>
    deps.appendAudit({
      at: DateTime.formatIso(DateTime.makeUnsafe(deps.now())),
      sessionId: id,
      bundleId: target.bundleId,
      windowId: target.windowId,
      operation,
      outcome,
    });

  /** Limits the session while no thread has it, and lifts the limit while one does. */
  const setLimit = (current: ActiveSession, limited: boolean) => {
    current.limit?.cancel();
    current.limit = limited
      ? {
          deadline: deps.now() + UNSHARED_DURATION_MS,
          cancel: deps.expireAfter(UNSHARED_DURATION_MS, () => {
            if (active === current) void endActive().catch(() => undefined);
          }),
        }
      : null;
  };
  const overdue = (current: ActiveSession) =>
    current.limit !== null && deps.now() >= current.limit.deadline;

  /** Ends the elements helper, so no control id given out so far can be used again. */
  const closeElements = (current: ActiveSession) => {
    current.elementsReader = null;
    current.elements.close();
  };
  /** Ends it when this access read the ids in use, and leaves another access's ids alone. */
  const closeElementsReadBy = (current: ActiveSession, token: string | undefined) => {
    if (token !== undefined && current.elementsReader === "Bearer " + token) closeElements(current);
  };

  const endInstructions = (current: ActiveSession) => {
    const instructions = current.instructions;
    if (!instructions) return;
    current.instructions = null;
    instructions.cancel();
    instructions.abort.abort();
    closeElementsReadBy(current, instructions.token);
  };

  const revokeShare = async (current: ActiveSession) => {
    const { share } = current;
    if (share === null) return;
    current.share = null;
    share.abort.abort();
    closeElementsReadBy(current, share.token);
    // The bearer is already dead, so a file that cannot be removed grants nothing.
    await deps.writeGrant?.(null).catch(() => undefined);
  };

  const endActive = async () => {
    const previous = active;
    if (!previous) return;
    active = null;
    previous.abort.abort();
    previous.limit?.cancel();
    endInstructions(previous);
    previous.stopWatchingLock();
    previous.unregister();
    const revoked = revokeShare(previous);
    announce();
    await revoked;
    await audit(previous, "stop", "stopped");
  };

  const stop = async () => {
    pending?.abort();
    await endActive();
  };

  const emergencyStop = () => {
    // Revocation precedes the audit write, so stopping also works when the disk is unavailable.
    void stop().catch(() => undefined);
  };

  const getState: HostComputerUseBridge["getState"] = async () => {
    const { permissions } = await readPermissions();
    if (active && overdue(active)) await endActive();
    return { available: deps.available, enabled, permissions, session: currentSession() };
  };

  const requireEnabledPermissions = async () => {
    if (!deps.available || !enabled) throw new Error("Host computer use is off.");
    const { granted } = await readPermissions();
    if (!granted) {
      throw new Error("Allow Accessibility and Screen Recording in System Settings.");
    }
  };

  const run = async <A>(
    sessionId: string,
    operation: Exclude<HostComputerUseAuditEntry["operation"], "start" | "stop">,
    perform: (target: NativeTarget, signal: AbortSignal, session: ActiveSession) => Promise<A>,
    agent?: { readonly authorization: string; readonly signal: AbortSignal },
  ): Promise<A> => {
    const current = active;
    if (!current || current.id !== sessionId) {
      throw new Error("The host computer use session has ended.");
    }
    if (current.sharing) throw new Error("A host computer use operation is already in progress.");
    const instructions =
      current.instructions && agent?.authorization === "Bearer " + current.instructions.token
        ? current.instructions
        : null;
    const share = agent === undefined || instructions ? null : current.share;
    const acts = operation !== "preview" && operation !== "look";
    const lock = new AbortController();
    const signal = AbortSignal.any([
      current.abort.signal,
      ...(agent === undefined ? [] : [agent.signal]),
      ...(share === null ? [] : [share.abort.signal]),
      ...(instructions === null ? [] : [instructions.abort.signal]),
      lock.signal,
    ]);
    const verify = () => {
      if (
        active !== current ||
        overdue(current) ||
        (instructions &&
          (current.instructions !== instructions || deps.now() >= instructions.deadline))
      ) {
        throw new Error("The host computer use session has ended.");
      }
      // A share can outlast the user's attention, but nothing runs while nobody could see it.
      if (lock.signal.aborted || deps.screenLocked()) throw new Error(SCREEN_LOCKED);
      if (agent?.signal.aborted) throw new Error("The agent stopped waiting for this operation.");
      // A thread's queued work must not run once its share ends or moves to another thread.
      if (
        agent !== undefined &&
        !instructions &&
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
    const stopWatching = deps.onScreenLock(() => lock.abort(new Error(SCREEN_LOCKED)));
    try {
      await previous.catch(() => undefined);
      verify();
      const wait = current.lastPreviewAt + PREVIEW_INTERVAL_MS - deps.now();
      if (operation === "preview" && wait > 0) await deps.sleep(wait);
      verify();
      await requireEnabledPermissions();
      verify();
      await audit(current, operation, "attempted");
      verify();
      if (operation === "focus" && agent) {
        const approved = await deps.approveFocus(current.target, signal);
        verify();
        await audit(current, operation, approved ? "approved" : "denied");
        if (!approved)
          throw new Error(
            "The user did not approve bringing this window forward. Leave it in the background.",
          );
        await requireEnabledPermissions();
        verify();
      }
      if (operation === "preview") current.lastPreviewAt = deps.now();
      let result: A;
      try {
        result = await endOnMissingPermission(perform(current.target, signal, current));
      } catch (error) {
        await audit(current, operation, "failed");
        // Killing the helper does not take back what the app was already asked.
        if (acts && signal.aborted && !isMissingPermission(error)) {
          throw new Error(
            lock.signal.aborted ? `${MAY_HAVE_HAPPENED} ${SCREEN_LOCKED}` : MAY_HAVE_HAPPENED,
            { cause: error },
          );
        }
        throw lock.signal.aborted ? new Error(SCREEN_LOCKED) : error;
      }
      await audit(current, operation, "completed");
      // An action that is done is reported as done. A picture or list is not handed over any more.
      if (!acts) verify();
      return result;
    } finally {
      stopWatching();
      turn.resolve();
    }
  };

  const readerOf = (agent: Parameters<typeof run>[3]) => agent?.authorization ?? null;

  const act = (
    sessionId: string,
    action: HostComputerUseAction,
    focus: boolean,
    agent?: Parameters<typeof run>[3],
  ) =>
    run(
      sessionId,
      action.kind,
      async (target, signal, current): Promise<HostComputerUseActOutcome> => {
        current.pointer = null;
        if (!("element" in action)) {
          // First, so an action that fails halfway also leaves no id from before it.
          closeElements(current);
          await deps.act(target, action, signal, focus || action.kind === "focus");
          if ("x" in action) {
            const [x, y] = action.kind === "drag" ? action.points.at(-1)! : [action.x, action.y];
            current.pointer = { x, y, until: deps.now() + 3500 };
          }
          return "in-front";
        }
        if (current.elementsReader !== readerOf(agent)) throw new Error(LOOK_AGAIN);
        const reply = await current.elements.request(
          action.kind === "set"
            ? { operation: "set", element: action.element, text: action.text }
            : action.kind === "adjust"
              ? { operation: "adjust", element: action.element, value: action.value }
              : { operation: action.kind, element: action.element },
          signal,
        );
        if (reply.outcome === undefined) {
          throw new Error(reply.error ?? "The macOS computer use helper could not be read.");
        }
        return reply.outcome;
      },
      agent,
    );

  /** The window's controls, or why none can be used in the background. */
  const look = (sessionId: string, agent: Parameters<typeof run>[3]) =>
    run(
      sessionId,
      "look",
      async (_target, signal, current) => {
        current.elementsReader = readerOf(agent);
        const reply = await current.elements.request({ operation: "look" }, signal);
        return (
          reply.controls ??
          `No controls can be used in the background: ${reply.error ?? "the window could not be read."} Other actions need the window in front.`
        );
      },
      agent,
    );

  const stopSharing = async (current: ActiveSession) => {
    if (current.share === null) return;
    const revoked = revokeShare(current);
    if (active === current) {
      setLimit(current, true);
      announce();
    }
    await revoked;
    await audit(current, "agent-access", "stopped");
  };

  /** Starts the session its caller has just had approved, in place of any other. */
  const begin = async (
    id: string,
    target: NativeTarget,
    mentionId: string | null,
  ): Promise<ActiveSession> => {
    const unregister = deps.registerStop(emergencyStop);
    if (!unregister) {
      await audit({ id, target }, "start", "failed");
      throw new Error("The emergency stop shortcut is unavailable.");
    }
    const abort = new AbortController();
    const elements = deps.openElements(target, abort.signal);
    const started: ActiveSession = {
      id,
      target,
      limit: null,
      abort,
      unregister,
      queue: Promise.resolve(),
      sharing: false,
      agentSocket: null,
      instructions: null,
      mentionId,
      share: null,
      lastPreviewAt: -Infinity,
      pointer: null,
      elements,
      elementsReader: null,
      stopWatchingLock: deps.onScreenLock(() => closeElements(started)),
    };
    active = started;
    setLimit(started, true);
    announce();
    // An app can show a closed window again with new content, so closing it ends the session.
    // A watcher that fails ends it too: nothing would notice the window closing.
    void deps
      .windowClosed(target, started.abort.signal)
      .catch(() => undefined)
      .then(() => (active === started ? stop() : undefined))
      .catch(() => undefined);
    return started;
  };

  const connect = (current: ActiveSession, open: NonNullable<Dependencies["openAgentSocket"]>) =>
    open({
      signal: current.abort.signal,
      access: (authorization) => {
        if (current.share && authorization === "Bearer " + current.share.token) return "thread";
        const grant = current.instructions;
        return grant && deps.now() < grant.deadline && authorization === "Bearer " + grant.token
          ? "instructions"
          : null;
      },
      act: (action, agent) => act(current.id, action, false, agent),
      look: (agent) => look(current.id, agent),
      preview: (agent, region) =>
        run(current.id, "preview", (target, signal) => deps.preview(target, signal, region), agent),
      // The thread is finished or open to a guest, so nothing should outlive it here.
      revoke: async () => {
        if (active === current) await endActive();
      },
    });

  const publishToThread = async (
    current: ActiveSession,
    socket: AgentSocket,
    { threadId, threadTitle }: { readonly threadId: string; readonly threadTitle: string },
  ) => {
    const { writeGrant, sealGrant } = deps;
    if (!writeGrant || !sealGrant) return false;
    // Cut off the previous thread and let its admitted work drain before publishing.
    if (current.share !== null) setLimit(current, true);
    await revokeShare(current);
    await current.queue.catch(() => undefined);
    const { text, token } = await sealGrant({
      shareId: deps.id(),
      threadId,
      socketPath: socket.path,
      targets: [
        {
          name: current.target.name,
          bundleId: current.target.bundleId,
          title: current.target.title,
        },
      ],
    });
    if (active !== current) return false;
    const share = { threadId, threadTitle, token, abort: new AbortController() };
    current.share = share;
    await writeGrant(text);
    if (active === current && current.share === share) {
      setLimit(current, false);
      announce();
      return true;
    }
    await writeGrant(null);
    return false;
  };

  /** One approval, then a new session shared with the thread. Any other session ends only then. */
  const shareWindow = async (
    wanted: NativeTarget,
    mentionId: string | null,
    thread: { readonly threadId: string; readonly threadTitle: string },
    approval: AbortController,
  ): Promise<HostComputerUseShareResult> => {
    const { approveMention, openAgentSocket } = deps;
    if (!approveMention || !openAgentSocket) return { status: "off" };
    const find = async () => {
      const found = (await discover()).find((candidate) => isSameWindow(candidate, wanted));
      approval.signal.throwIfAborted();
      return found;
    };
    const target = await find();
    if (!target) return { status: "window-gone" };
    const id = deps.id();
    const replaced = active;
    const answer = await approveMention(
      {
        target,
        threadTitle: thread.threadTitle,
        replaces: replaced && {
          name: replaced.target.name,
          threadTitle: replaced.share?.threadTitle ?? null,
        },
      },
      approval.signal,
    );
    if (answer === "not-asked") return { status: "not-asked" };
    const asked = { id, target };
    if (answer !== "approved" || approval.signal.aborted) {
      await audit(asked, "start", "denied");
      return { status: "declined" };
    }
    await audit(asked, "start", "approved");
    await audit(asked, "agent-access", "approved");
    await requireEnabledPermissions();
    approval.signal.throwIfAborted();
    // The question can stay open for a while, so the window is looked up again after it.
    const approved = await find();
    if (!approved) return { status: "window-gone" };
    // The user approved ending the session the question named, not one started since.
    if (active !== null && active !== replaced) {
      throw new Error("Stop the current host computer use session first.");
    }
    await endActive();
    approval.signal.throwIfAborted();
    const started = await begin(id, approved, mentionId);
    started.sharing = true;
    try {
      started.agentSocket = await connect(started, openAgentSocket);
      if (!(await publishToThread(started, started.agentSocket, thread))) {
        throw new Error("The host computer use session has ended.");
      }
    } catch (error) {
      if (active === started) await endActive();
      throw error;
    } finally {
      started.sharing = false;
    }
    if (mentionId !== null) mentions.delete(mentionId);
    return { status: "shared" };
  };

  /** Why no one can be asked, or null. Off and missing permissions have their own way forward. */
  const cannotAsk = async (): Promise<HostComputerUseShareResult | null> => {
    if (!deps.available || !enabled) return { status: "off" };
    const { granted } = await readPermissions();
    return granted ? null : { status: "permissions" };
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
      current.id !== sessionId ||
      overdue(current)
    ) {
      throw new Error("The host computer use session has ended.");
    }
    if (current.sharing) throw new Error("A host computer use operation is already in progress.");
    // Copied instructions were already approved for anyone holding them; each thread asks again.
    if (
      audience.kind === "instructions" &&
      current.instructions &&
      deps.now() < current.instructions.deadline &&
      current.agentSocket
    ) {
      return current.agentSocket;
    }
    current.sharing = true;
    try {
      await requireEnabledPermissions();
      current.abort.signal.throwIfAborted();
      await audit(current, "agent-access", "attempted");
      current.abort.signal.throwIfAborted();
      const approved = await approveAgent(current.target, audience, current.abort.signal);
      await audit(current, "agent-access", approved ? "approved" : "denied");
      current.abort.signal.throwIfAborted();
      if (!approved) return null;
      current.agentSocket ??= await connect(current, openAgentSocket);
      if (audience.kind === "instructions") {
        // Reusing the socket's path must not revive an expired copy of the instructions.
        endInstructions(current);
        current.instructions = {
          token: current.agentSocket.issueToken(),
          deadline: deps.now() + UNSHARED_DURATION_MS,
          abort: new AbortController(),
          cancel: deps.expireAfter(UNSHARED_DURATION_MS, () => endInstructions(current)),
        };
      }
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
      if (!next) {
        mentions.clear();
        unsent.clear();
        await stop();
        announce();
      }
      return getState();
    },
    async listTargets() {
      await requireEnabledPermissions();
      const targets = await discover();
      if (!enabled) return [];
      return targets.map(visible);
    },
    async start(requested) {
      if (active || pending) throw new Error("Stop the current host computer use session first.");
      const approval = new AbortController();
      pending = approval;
      deps.followPage(emergencyStop);
      try {
        await requireEnabledPermissions();
        const targets = await discover();
        const target = targets.find(
          (candidate) =>
            candidate.pid === requested.pid &&
            candidate.windowId === requested.windowId &&
            candidate.bundleId === requested.bundleId &&
            candidate.title === requested.title,
        );
        if (!target) throw new Error("The selected app window is no longer available.");
        approval.signal.throwIfAborted();
        const session = { id: deps.id(), target };
        const approved = await deps.approve(visible(target), approval.signal);
        if (!approved || approval.signal.aborted) {
          await audit(session, "start", "denied");
          return null;
        }
        await audit(session, "start", "approved");
        await requireEnabledPermissions();
        approval.signal.throwIfAborted();
        await begin(session.id, target, null);
        return currentSession();
      } finally {
        pending = null;
      }
    },
    act: async ({ sessionId, action }) => {
      await act(sessionId, action, true);
    },
    preview: (sessionId) =>
      run(sessionId, "preview", async (target, signal, current) => {
        const frame = await deps.preview(target, signal);
        const point = current.pointer;
        return point && point.until > deps.now()
          ? { ...frame, pointer: { x: point.x, y: point.y } }
          : frame;
      }),
    stop,
    async agentInstructions(sessionId) {
      const socket = await shareAgentSocket(sessionId, { kind: "instructions" });
      return socket && socket === active?.agentSocket && active.instructions
        ? agentInstructions(socket.path, active.instructions.token)
        : null;
    },
    async shareWithThread({ sessionId, threadId, threadTitle }) {
      const current = active;
      if (current?.id === sessionId && current.share?.threadId === threadId) return true;
      if (!current) throw new Error("The host computer use session has ended.");
      if (!deps.writeGrant || !deps.sealGrant) return false;
      const socket = await shareAgentSocket(
        sessionId,
        { kind: "thread", title: threadTitle },
        (open) => publishToThread(current, open, { threadId, threadTitle }),
      );
      return socket !== null;
    },
    async listMentionApps() {
      await requireEnabledPermissions();
      const targets = await listTargets();
      if (!enabled || !deps.mentionId) return [];
      const apps = new Map<
        number,
        { name: string; icon?: string; windows: Array<{ mentionId: string; title: string }> }
      >();
      for (const { icon, ...target } of targets) {
        const app = apps.get(target.pid) ?? { name: target.name, windows: [] };
        const mentionId = deps.mentionId();
        mentions.set(mentionId, target);
        const [oldest] = mentions.keys();
        if (mentions.size > MAX_MENTIONS && oldest !== undefined) mentions.delete(oldest);
        app.windows.push({ mentionId, title: target.title });
        if (icon !== undefined) app.icon ??= icon;
        apps.set(target.pid, app);
      }
      return [...apps.values()];
    },
    async shareMentions({ mentionIds, threadId, threadTitle }) {
      const [mentionId] = mentionIds;
      if (mentionId === undefined) return { status: "not-picked" };
      if (mentionIds.length > 1) return { status: "too-many" };
      if (pending || active?.sharing) {
        throw new Error("A host computer use operation is already in progress.");
      }
      const approval = new AbortController();
      pending = approval;
      deps.followPage(emergencyStop);
      try {
        const refused = await cannotAsk();
        if (refused) return refused;
        const wanted = mentions.get(mentionId);
        const current = active;
        if (
          current?.share?.threadId === threadId &&
          (wanted ? isSameWindow(current.target, wanted) : current.mentionId === mentionId)
        ) {
          // The pick lasts until its message is sent, so a send that fails can be tried again.
          return { status: "already-shared" };
        }
        if (!wanted) return { status: "not-picked" };
        const thread = { threadId, threadTitle };
        const result = await shareWindow(wanted, mentionId, thread, approval);
        if (result.status === "shared") unsent.set(mentionId, wanted);
        return result;
      } finally {
        if (pending === approval) pending = null;
      }
    },
    async cancelMentions(ids) {
      for (const id of ids) {
        const wanted = unsent.get(id);
        unsent.delete(id);
        if (!wanted) continue;
        mentions.set(id, wanted);
        if (active?.mentionId === id) await endActive();
      }
    },
    async dropMentions(ids) {
      for (const id of ids) {
        mentions.delete(id);
        unsent.delete(id);
      }
    },
    async stopSharing(sessionId) {
      if (active?.id === sessionId) await stopSharing(active);
    },
    audit: deps.readAudit,
    openPermissions: deps.openPermissions,
  };
  return service;
}
