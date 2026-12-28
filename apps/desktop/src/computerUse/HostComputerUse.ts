import * as Arr from "effect/Array";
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
  type AgentCaller,
  type AgentSocket,
  type AgentSocketInput,
} from "./HostComputerUseAgent.ts";
import type { WindowElementsHelper } from "./WindowElementsHelper.ts";

export type NativeTarget = HostComputerUseTarget & { readonly launchedAt: number };

/** Actions that need the window in front. The others go through the session's elements helper. */
export type FrontAction = Exclude<HostComputerUseAction, { readonly element: string }>;

/** The session mentioned windows would replace, as their approval names it. */
export interface ReplacedSession {
  readonly names: ReadonlyArray<string>;
  readonly threadTitle: string | null;
}

interface Dependencies {
  readonly available: boolean;
  readonly permissions: () => Promise<HostComputerUsePermissions>;
  /** Front to back. The first window of each app may carry the app's icon. */
  readonly listTargets: () => Promise<ReadonlyArray<NativeTarget & { readonly icon?: string }>>;
  readonly approveFocus: (target: HostComputerUseTarget, signal: AbortSignal) => Promise<boolean>;
  readonly approve: (target: HostComputerUseTarget, signal: AbortSignal) => Promise<boolean>;
  /** One question that covers every window and sharing them with the thread. */
  readonly approveMention?: (
    request: {
      readonly targets: ReadonlyArray<NativeTarget>;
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
    targets: ReadonlyArray<NativeTarget>,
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
  /** A shared window's id, short enough for an agent to repeat and never given out twice. */
  readonly windowId: () => string;
  readonly expireAfter: (milliseconds: number, stop: () => void) => () => void;
}

const UNSHARED_DURATION_MS = HOST_COMPUTER_USE_UNSHARED_MINUTES * 60 * 1000;
const PREVIEW_INTERVAL_MS = 750;
const MAX_MENTIONS = 10_000;
const SESSION_ENDED = "The host computer use session has ended.";
const SCREEN_LOCKED =
  "The Mac's screen is locked, so the shared window can't be used until it is unlocked.";
const MAY_HAVE_HAPPENED =
  "This was stopped while it was under way, so it may have happened. Look before you try again.";
const WINDOW_NOT_SHARED =
  "That window is closed or was taken out of this share, so nothing was done in it.";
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

interface SharedWindow {
  readonly id: string;
  readonly target: NativeTarget;
  readonly abort: AbortController;
  /** Aborted once the window is no longer shared, alone or with its session. */
  readonly lifetime: AbortSignal;
  /** The mentions whose approval shared it. */
  readonly mentionIds: ReadonlyArray<string>;
  lastPreviewAt: number;
  pointer: { x: number; y: number; until: number } | null;
  readonly elements: WindowElementsHelper;
  /** Whose look the helper's control ids come from. Nobody else can use them. */
  elementsReader: string | null;
  /** The copy of its instructions an agent outside CCode can use. */
  instructions: {
    readonly token: string;
    readonly deadline: number;
    readonly abort: AbortController;
    readonly cancel: () => void;
  } | null;
}

interface WantedWindow {
  readonly target: NativeTarget;
  readonly mentionIds: ReadonlyArray<string>;
}

/** A window the chat already has, under the mentions of the message being sent. */
interface KeptWindow {
  readonly window: SharedWindow;
  readonly mentionIds: ReadonlyArray<string>;
}

interface ActiveSession {
  readonly id: string;
  /** Never empty while the session is active. */
  readonly windows: Map<string, SharedWindow>;
  /** Whether a second window ever joined. From then on nothing may leave out which one it means. */
  several: boolean;
  /** When the session ends unless a thread has it by then; null while one does. */
  limit: { readonly deadline: number; readonly cancel: () => void } | null;
  readonly abort: AbortController;
  readonly unregister: () => void;
  queue: Promise<unknown>;
  sharing: boolean;
  agentSocket: AgentSocket | null;
  share: {
    readonly shareId: string;
    readonly threadId: string;
    readonly threadTitle: string;
    readonly token: string;
    readonly abort: AbortController;
  } | null;
  readonly stopWatchingLock: () => void;
}

export function createHostComputerUse(deps: Dependencies): HostComputerUseBridge {
  let enabled = false;
  /** The open question. `threadId` is set when it asks to share mentioned windows with a chat. */
  let pending: { readonly approval: AbortController; readonly threadId?: string } | null = null;
  let active: ActiveSession | null = null;
  // Kept here and never in the renderer's draft or a message: an id alone names no window.
  const mentions = new Map<string, NativeTarget>();
  /** Mentions whose approval shared a window, kept until their message is sent or given up. */
  const unsent = new Map<string, NativeTarget>();

  const visible = ({ launchedAt: _, ...target }: NativeTarget): HostComputerUseTarget => target;

  const windowsOf = (current: ActiveSession) => [...current.windows.values()];
  const targetsOf = (current: ActiveSession) => windowsOf(current).map(({ target }) => target);

  const currentSession = (): HostComputerUseSession | null => {
    if (active === null) return null;
    const targets = windowsOf(active).map(({ id, target }) => ({ ...visible(target), id }));
    if (!Arr.isArrayNonEmpty(targets)) return null;
    return {
      id: active.id,
      targets,
      ...(active.limit === null
        ? {}
        : { expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.limit.deadline)) }),
      ...(active.share === null ? {} : { threadId: active.share.threadId }),
    };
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
    sessionId: string,
    target: NativeTarget,
    operation: HostComputerUseAuditEntry["operation"],
    outcome: HostComputerUseAuditEntry["outcome"],
  ) =>
    deps.appendAudit({
      at: DateTime.formatIso(DateTime.makeUnsafe(deps.now())),
      sessionId,
      bundleId: target.bundleId,
      windowId: target.windowId,
      operation,
      outcome,
    });
  const auditAll = async (
    sessionId: string,
    targets: ReadonlyArray<NativeTarget>,
    ...entry: [HostComputerUseAuditEntry["operation"], HostComputerUseAuditEntry["outcome"]]
  ) => {
    for (const target of targets) await audit(sessionId, target, ...entry);
  };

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
  const closeElements = (window: SharedWindow) => {
    window.elementsReader = null;
    window.elements.close();
  };
  /** Ends those whose ids in use this access read, and leaves another access's ids alone. */
  const closeElementsReadBy = (current: ActiveSession, token: string) => {
    for (const window of current.windows.values()) {
      if (window.elementsReader === "Bearer " + token) closeElements(window);
    }
  };

  let grantWork: Promise<void> = Promise.resolve();
  /**
   * Writes the grant for whatever is shared once earlier writes are done, so the last write always
   * matches the last change. It never carries access: the desktop checks each bearer and window.
   */
  const syncGrant = (): Promise<void> => {
    const { sealGrant, writeGrant } = deps;
    if (!sealGrant || !writeGrant) return Promise.resolve();
    grantWork = grantWork
      .catch(() => undefined)
      .then(async () => {
        const current = active;
        const share = current?.share;
        if (!current || !share || !current.agentSocket) return writeGrant(null);
        const { text } = await sealGrant(grantFor(current, current.agentSocket, share));
        if (active === current && current.share === share) await writeGrant(text);
      });
    return grantWork;
  };
  const grantFor = (
    current: ActiveSession,
    socket: AgentSocket,
    { shareId, threadId }: { readonly shareId: string; readonly threadId: string },
  ): HostComputerUseGrant => {
    const targets = windowsOf(current).map(({ id, target: { name, bundleId, title } }) => ({
      id,
      name,
      bundleId,
      title,
    }));
    if (!Arr.isArrayNonEmpty(targets)) throw new Error(SESSION_ENDED);
    return { shareId, threadId, socketPath: socket.path, targets };
  };

  const endInstructions = (current: ActiveSession, window: SharedWindow) => {
    const { instructions } = window;
    if (!instructions) return;
    window.instructions = null;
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
    await syncGrant().catch(() => undefined);
  };

  const endActive = async () => {
    const previous = active;
    if (!previous) return;
    active = null;
    previous.abort.abort();
    previous.limit?.cancel();
    for (const window of previous.windows.values()) endInstructions(previous, window);
    previous.stopWatchingLock();
    previous.unregister();
    const revoked = revokeShare(previous);
    announce();
    await revoked;
    await auditAll(previous.id, targetsOf(previous), "stop", "stopped");
  };

  /** Ends access to one window at once, queued work included. The last one ends the session. */
  const endWindow = async (current: ActiveSession, window: SharedWindow) => {
    if (active !== current || current.windows.get(window.id) !== window) return;
    if (current.windows.size === 1) return endActive();
    current.windows.delete(window.id);
    window.abort.abort();
    endInstructions(current, window);
    announce();
    // A list that cannot be corrected would show the window as shared, so nothing stays shared.
    if (current.share !== null) await syncGrant().catch(endActive);
    await audit(current.id, window.target, "stop", "stopped");
  };

  const stop = async () => {
    pending?.approval.abort();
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

  /**
   * The window `windowId` names. Without one, only a session that never had a second can tell. The
   * server always names one for a chat's agent, so this is for copied instructions and Settings.
   */
  const windowNamed = (current: ActiveSession, windowId: string | undefined) => {
    const window =
      windowId !== undefined
        ? current.windows.get(windowId)
        : current.several
          ? undefined
          : current.windows.values().next().value;
    if (!window) throw new Error(WINDOW_NOT_SHARED);
    return window;
  };

  /** The window whose copied instructions carry this authorization. */
  const windowInstructedBy = (current: ActiveSession, authorization: string | undefined) =>
    windowsOf(current).find(
      ({ instructions }) =>
        instructions !== null && authorization === "Bearer " + instructions.token,
    );

  const run = async <A>(
    sessionId: string,
    windowId: string | undefined,
    operation: Exclude<HostComputerUseAuditEntry["operation"], "start" | "stop">,
    perform: (window: SharedWindow, signal: AbortSignal) => Promise<A>,
    agent?: AgentCaller,
  ): Promise<A> => {
    const current = active;
    if (!current || current.id !== sessionId) throw new Error(SESSION_ENDED);
    if (current.sharing) throw new Error("A host computer use operation is already in progress.");
    // Copied instructions are for the one window their approval named.
    const instructed = windowInstructedBy(current, agent?.authorization);
    const instructions = instructed?.instructions ?? null;
    const share = agent === undefined || instructions ? null : current.share;
    const window = instructed ?? windowNamed(current, windowId);
    const { target } = window;
    const acts = operation !== "preview" && operation !== "look";
    const lock = new AbortController();
    const signal = AbortSignal.any([
      current.abort.signal,
      window.abort.signal,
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
          (window.instructions !== instructions || deps.now() >= instructions.deadline))
      ) {
        throw new Error(SESSION_ENDED);
      }
      if (current.windows.get(window.id) !== window) throw new Error(WINDOW_NOT_SHARED);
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
    // The Mac has one keyboard and one window in front, so every window's operations take turns.
    const previous = current.queue;
    const turn = Promise.withResolvers<void>();
    current.queue = turn.promise;
    const stopWatching = deps.onScreenLock(() => lock.abort(new Error(SCREEN_LOCKED)));
    try {
      await previous.catch(() => undefined);
      verify();
      const wait = window.lastPreviewAt + PREVIEW_INTERVAL_MS - deps.now();
      if (operation === "preview" && wait > 0) await deps.sleep(wait);
      verify();
      await requireEnabledPermissions();
      verify();
      await audit(current.id, target, operation, "attempted");
      verify();
      if (operation === "focus" && agent) {
        const approved = await deps.approveFocus(target, signal);
        verify();
        await audit(current.id, target, operation, approved ? "approved" : "denied");
        if (!approved)
          throw new Error(
            "The user did not approve bringing this window forward. Leave it in the background.",
          );
        await requireEnabledPermissions();
        verify();
      }
      if (operation === "preview") window.lastPreviewAt = deps.now();
      let result: A;
      try {
        result = await endOnMissingPermission(perform(window, signal));
      } catch (error) {
        await audit(current.id, target, operation, "failed");
        // Killing the helper does not take back what the app was already asked.
        if (acts && signal.aborted && !isMissingPermission(error)) {
          throw new Error(
            lock.signal.aborted ? `${MAY_HAVE_HAPPENED} ${SCREEN_LOCKED}` : MAY_HAVE_HAPPENED,
            { cause: error },
          );
        }
        throw lock.signal.aborted ? new Error(SCREEN_LOCKED) : error;
      }
      await audit(current.id, target, operation, "completed");
      // An action that is done is reported as done. A picture or list is not handed over any more.
      if (!acts) verify();
      return result;
    } finally {
      stopWatching();
      turn.resolve();
    }
  };

  const readerOf = (agent: AgentCaller | undefined) => agent?.authorization ?? null;

  const act = (
    sessionId: string,
    windowId: string | undefined,
    action: HostComputerUseAction,
    focus: boolean,
    agent?: AgentCaller,
  ) =>
    run(
      sessionId,
      windowId,
      action.kind,
      async (window, signal): Promise<HostComputerUseActOutcome> => {
        window.pointer = null;
        if (!("element" in action)) {
          // First, so an action that fails halfway also leaves no id from before it.
          closeElements(window);
          await deps.act(window.target, action, signal, focus || action.kind === "focus");
          if ("x" in action) {
            const [x, y] = action.kind === "drag" ? action.points.at(-1)! : [action.x, action.y];
            window.pointer = { x, y, until: deps.now() + 3500 };
          }
          return "in-front";
        }
        if (window.elementsReader !== readerOf(agent)) throw new Error(LOOK_AGAIN);
        const reply = await window.elements.request(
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
  const look = (sessionId: string, agent: AgentCaller) =>
    run(
      sessionId,
      agent.windowId,
      "look",
      async (window, signal) => {
        window.elementsReader = readerOf(agent);
        const reply = await window.elements.request({ operation: "look" }, signal);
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
    await auditAll(current.id, targetsOf(current), "agent-access", "stopped");
  };

  const addWindow = (current: ActiveSession, { target, mentionIds }: WantedWindow) => {
    const abort = new AbortController();
    const lifetime = AbortSignal.any([current.abort.signal, abort.signal]);
    const window: SharedWindow = {
      id: deps.windowId(),
      target,
      abort,
      lifetime,
      mentionIds,
      lastPreviewAt: -Infinity,
      pointer: null,
      elements: deps.openElements(target, lifetime),
      elementsReader: null,
      instructions: null,
    };
    current.windows.set(window.id, window);
    if (current.windows.size > 1) current.several = true;
    // An app can show a closed window again with new content, so closing it ends access to it.
    // A watcher that fails ends it too: nothing would notice the window closing.
    void deps
      .windowClosed(target, lifetime)
      .catch(() => undefined)
      .then(() => endWindow(current, window))
      .catch(() => undefined);
    return window;
  };

  /** Starts the session its caller has just had approved, in place of any other. */
  const begin = async (id: string, wanted: ReadonlyArray<WantedWindow>): Promise<ActiveSession> => {
    const unregister = deps.registerStop(emergencyStop);
    if (!unregister) {
      await auditAll(
        id,
        wanted.map(({ target }) => target),
        "start",
        "failed",
      );
      throw new Error("The emergency stop shortcut is unavailable.");
    }
    const started: ActiveSession = {
      id,
      windows: new Map(),
      several: false,
      limit: null,
      abort: new AbortController(),
      unregister,
      queue: Promise.resolve(),
      sharing: false,
      agentSocket: null,
      share: null,
      stopWatchingLock: deps.onScreenLock(() => {
        for (const window of started.windows.values()) closeElements(window);
      }),
    };
    active = started;
    for (const window of wanted) addWindow(started, window);
    setLimit(started, true);
    announce();
    return started;
  };

  const connect = (current: ActiveSession, open: NonNullable<Dependencies["openAgentSocket"]>) =>
    open({
      signal: current.abort.signal,
      access: (authorization) => {
        if (current.share && authorization === "Bearer " + current.share.token) return "thread";
        const grant = windowInstructedBy(current, authorization)?.instructions;
        return grant && deps.now() < grant.deadline ? "instructions" : null;
      },
      act: (action, agent) => act(current.id, agent.windowId, action, false, agent),
      look: (agent) => look(current.id, agent),
      preview: (agent, region) =>
        run(
          current.id,
          agent.windowId,
          "preview",
          ({ target }, signal) => deps.preview(target, signal, region),
          agent,
        ),
      revoke: async (windowId) => {
        if (active !== current) return;
        const window = windowId === undefined ? undefined : current.windows.get(windowId);
        if (windowId !== undefined && !window) return;
        if (window && current.windows.size > 1) return endWindow(current, window);
        // The share is over, so its open question goes too. One from another chat is not its to answer.
        if (pending?.threadId !== undefined && pending.threadId === current.share?.threadId) {
          pending.approval.abort();
        }
        // The thread is finished or open to a guest, so nothing should outlive it here.
        return endActive();
      },
    });

  const publishToThread = async (
    current: ActiveSession,
    socket: AgentSocket,
    { threadId, threadTitle }: { readonly threadId: string; readonly threadTitle: string },
  ) => {
    const { sealGrant } = deps;
    if (!deps.writeGrant || !sealGrant) return false;
    // Cut off the previous thread and let its admitted work drain before publishing.
    if (current.share !== null) setLimit(current, true);
    await revokeShare(current);
    await current.queue.catch(() => undefined);
    const shareId = deps.id();
    const { token } = await sealGrant(grantFor(current, socket, { shareId, threadId }));
    if (active !== current) return false;
    const share = { shareId, threadId, threadTitle, token, abort: new AbortController() };
    current.share = share;
    await syncGrant();
    if (active !== current || current.share !== share) return false;
    setLimit(current, false);
    announce();
    return true;
  };

  const endedMentions = (windows: ReadonlyArray<KeptWindow>) =>
    windows.flatMap(({ window, mentionIds }) => (window.lifetime.aborted ? mentionIds : []));

  /**
   * Shares windows just added to a session. If one the message names closes meanwhile, none of them
   * stays, so the message never goes out naming a window its chat does not have.
   */
  const publishAdded = async (
    current: ActiveSession,
    added: ReadonlyArray<SharedWindow>,
    kept: ReadonlyArray<KeptWindow>,
    approval: AbortController,
    publish: () => Promise<void>,
  ): Promise<HostComputerUseShareResult> => {
    const thrown = await publish().then(
      () => null,
      (error: unknown) => ({ error }),
    );
    const failed = endedMentions([
      ...kept,
      ...added.map((window) => ({ window, mentionIds: window.mentionIds })),
    ]);
    if (thrown === null && failed.length === 0) return { status: "shared" };
    // Together, so every one is cut off before any file is written.
    await Promise.all(added.map((window) => endWindow(current, window)));
    if (failed.length > 0 && !approval.signal.aborted) return { status: "window-gone", failed };
    throw thrown === null ? new Error(SESSION_ENDED) : thrown.error;
  };

  /**
   * One approval, then every window is shared with the thread, or none is. They join the windows the
   * thread has. A session it does not have ends, once that is approved.
   */
  const shareWindows = async (
    wanted: ReadonlyArray<WantedWindow>,
    kept: ReadonlyArray<KeptWindow>,
    thread: { readonly threadId: string; readonly threadTitle: string },
    approval: AbortController,
  ): Promise<HostComputerUseShareResult> => {
    const { approveMention, openAgentSocket } = deps;
    if (!approveMention || !openAgentSocket) return { status: "off" };
    const find = async () => {
      const candidates = await discover();
      approval.signal.throwIfAborted();
      const found: WantedWindow[] = [];
      const failed: string[] = [];
      for (const { target, mentionIds } of wanted) {
        const now = candidates.find((candidate) => isSameWindow(candidate, target));
        if (now) found.push({ target: now, mentionIds });
        else failed.push(...mentionIds);
      }
      return { found, failed };
    };
    const before = await find();
    if (before.failed.length > 0) return { status: "window-gone", failed: before.failed };
    const targets = before.found.map(({ target }) => target);
    const id = deps.id();
    const previous = active;
    const joins = previous?.share?.threadId === thread.threadId ? previous : null;
    const answer = await approveMention(
      {
        targets,
        threadTitle: thread.threadTitle,
        replaces:
          previous && !joins
            ? {
                names: targetsOf(previous).map(({ name }) => name),
                threadTitle: previous.share?.threadTitle ?? null,
              }
            : null,
      },
      approval.signal,
    );
    if (answer === "not-asked") return { status: "not-asked" };
    const sessionId = joins?.id ?? id;
    if (answer !== "approved" || approval.signal.aborted) {
      await auditAll(sessionId, targets, "start", "denied");
      return { status: "declined" };
    }
    await auditAll(sessionId, targets, "start", "approved");
    await auditAll(sessionId, targets, "agent-access", "approved");
    await requireEnabledPermissions();
    approval.signal.throwIfAborted();
    // The question can stay open for a while, so the windows are looked up again after it.
    const approved = await find();
    const gone = [...endedMentions(kept), ...approved.failed];
    if (gone.length > 0) return { status: "window-gone", failed: gone };
    // The user approved what the question named: this session ending, or this thread having it.
    if (
      active !== null &&
      (active !== previous ||
        active.sharing ||
        (joins !== null && joins.share?.threadId !== thread.threadId))
    ) {
      throw new Error("Stop the current host computer use session first.");
    }
    if (joins !== null && active === joins) {
      const { share } = joins;
      const added = approved.found.map((window) => addWindow(joins, window));
      return publishAdded(joins, added, kept, approval, async () => {
        await syncGrant();
        if (active !== joins || joins.share !== share) throw new Error(SESSION_ENDED);
        announce();
      });
    }
    await endActive();
    approval.signal.throwIfAborted();
    const started = await begin(id, approved.found);
    started.sharing = true;
    try {
      return await publishAdded(started, windowsOf(started), [], approval, async () => {
        started.agentSocket = await connect(started, openAgentSocket);
        if (!(await publishToThread(started, started.agentSocket, thread))) {
          throw new Error(SESSION_ENDED);
        }
      });
    } finally {
      started.sharing = false;
    }
  };

  /** Why no one can be asked, or null. Off and missing permissions have their own way forward. */
  const cannotAsk = async (): Promise<HostComputerUseShareResult | null> => {
    if (!deps.available || !enabled) return { status: "off" };
    const { granted } = await readPermissions();
    return granted ? null : { status: "permissions" };
  };

  const shareAgentSocket = async (
    sessionId: string,
    audience:
      | { readonly kind: "instructions"; readonly windowId: string | undefined }
      | { readonly kind: "thread"; readonly title: string },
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
      throw new Error(SESSION_ENDED);
    }
    if (current.sharing) throw new Error("A host computer use operation is already in progress.");
    const window =
      audience.kind === "instructions" ? windowNamed(current, audience.windowId) : null;
    // Copied instructions were already approved for anyone holding them; each thread asks again.
    if (window?.instructions && deps.now() < window.instructions.deadline && current.agentSocket) {
      return current.agentSocket;
    }
    current.sharing = true;
    try {
      await requireEnabledPermissions();
      current.abort.signal.throwIfAborted();
      // Nothing joins the session while `sharing`, so this names every window the thread would get.
      const targets = window ? [window.target] : targetsOf(current);
      await auditAll(current.id, targets, "agent-access", "attempted");
      current.abort.signal.throwIfAborted();
      const approved = await approveAgent(
        targets,
        audience.kind === "thread" ? audience : { kind: "instructions" },
        window
          ? AbortSignal.any([current.abort.signal, window.abort.signal])
          : current.abort.signal,
      );
      await auditAll(current.id, targets, "agent-access", approved ? "approved" : "denied");
      current.abort.signal.throwIfAborted();
      if (!approved || window?.abort.signal.aborted) return null;
      current.agentSocket ??= await connect(current, openAgentSocket);
      if (window) {
        // Reusing the socket's path must not revive an expired copy of the instructions.
        endInstructions(current, window);
        window.instructions = {
          token: current.agentSocket.issueToken(),
          deadline: deps.now() + UNSHARED_DURATION_MS,
          abort: new AbortController(),
          cancel: deps.expireAfter(UNSHARED_DURATION_MS, () => endInstructions(current, window)),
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
      pending = { approval };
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
        const sessionId = deps.id();
        const approved = await deps.approve(visible(target), approval.signal);
        if (!approved || approval.signal.aborted) {
          await audit(sessionId, target, "start", "denied");
          return null;
        }
        await audit(sessionId, target, "start", "approved");
        await requireEnabledPermissions();
        approval.signal.throwIfAborted();
        await begin(sessionId, [{ target, mentionIds: [] }]);
        return currentSession();
      } finally {
        pending = null;
      }
    },
    act: async ({ sessionId, windowId, action }) => {
      await act(sessionId, windowId, action, true);
    },
    preview: (sessionId, windowId) =>
      run(sessionId, windowId, "preview", async (window, signal) => {
        const frame = await deps.preview(window.target, signal);
        const point = window.pointer;
        return point && point.until > deps.now()
          ? { ...frame, pointer: { x: point.x, y: point.y } }
          : frame;
      }),
    stop,
    async stopWindow({ sessionId, windowId }) {
      const current = active;
      const window = current?.id === sessionId ? current.windows.get(windowId) : undefined;
      if (current && window) await endWindow(current, window);
    },
    async agentInstructions(sessionId, windowId) {
      const socket = await shareAgentSocket(sessionId, { kind: "instructions", windowId });
      if (!socket || socket !== active?.agentSocket) return null;
      const window = windowId === undefined ? windowsOf(active)[0] : active.windows.get(windowId);
      return window?.instructions
        ? agentInstructions(socket.path, window.instructions.token)
        : null;
    },
    async shareWithThread({ sessionId, threadId, threadTitle }) {
      const current = active;
      if (current?.id === sessionId && current.share?.threadId === threadId) return true;
      if (!current) throw new Error(SESSION_ENDED);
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
      if (mentionIds.length === 0) return { status: "not-picked" };
      if (pending || active?.sharing) {
        throw new Error("A host computer use operation is already in progress.");
      }
      const approval = new AbortController();
      pending = { approval, threadId };
      deps.followPage(emergencyStop);
      try {
        const refused = await cannotAsk();
        if (refused) return refused;
        const has = active?.share?.threadId === threadId ? windowsOf(active) : [];
        const kept: KeptWindow[] = [];
        const wanted: Array<{ target: NativeTarget; mentionIds: string[] }> = [];
        const failed: string[] = [];
        for (const mentionId of new Set(mentionIds)) {
          const target = mentions.get(mentionId);
          // The pick lasts until its message is sent, so a send that fails can be tried again.
          const shared = has.find((window) =>
            target ? isSameWindow(window.target, target) : window.mentionIds.includes(mentionId),
          );
          if (shared) {
            kept.push({ window: shared, mentionIds: [mentionId] });
            continue;
          }
          if (!target) {
            failed.push(mentionId);
            continue;
          }
          const same = wanted.find((other) => isSameWindow(other.target, target));
          if (same) same.mentionIds.push(mentionId);
          else wanted.push({ target, mentionIds: [mentionId] });
        }
        if (failed.length > 0) return { status: "not-picked", failed };
        if (wanted.length === 0) return { status: "already-shared" };
        const result = await shareWindows(wanted, kept, { threadId, threadTitle }, approval);
        if (result.status !== "shared") return result;
        for (const { target, mentionIds: ids } of wanted) {
          for (const id of ids) {
            mentions.delete(id);
            unsent.set(id, target);
          }
        }
        return result;
      } finally {
        if (pending?.approval === approval) pending = null;
      }
    },
    async cancelMentions(ids) {
      for (const id of ids) {
        const wanted = unsent.get(id);
        unsent.delete(id);
        if (!wanted) continue;
        mentions.set(id, wanted);
        const current = active;
        const added =
          current && windowsOf(current).find((window) => window.mentionIds.includes(id));
        if (added) await endWindow(current, added);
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
