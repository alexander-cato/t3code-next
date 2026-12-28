// oxlint-disable effecttsgo/node-builtin-import -- a small Node process stands in for the native helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import { describe, expect, it, vi } from "vite-plus/test";
import { HOST_COMPUTER_USE_UNSHARED_MINUTES } from "@t3tools/contracts/hostComputerUse";
import type {
  HostComputerUseAction,
  HostComputerUseAuditEntry,
  HostComputerUseGrant,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";
import {
  createHostComputerUse,
  MissingPermissionError,
  type NativeTarget,
} from "./HostComputerUse.ts";
import type { AgentSocketInput } from "./HostComputerUseAgent.ts";
import { askWhileOpen, onPageGone, windowToAskIn } from "./HostComputerUsePage.ts";
import { openWindowElements, type WindowElementsHelper } from "./WindowElementsHelper.ts";

const target: NativeTarget = {
  pid: 135,
  windowId: 42,
  name: "Fixture App",
  bundleId: "test.fixture",
  title: "Document",
  launchedAt: 100,
};

const otherWindow: NativeTarget = { ...target, windowId: 43, title: "Other" };
const thread = { threadId: "thread-1", threadTitle: "Fix" };

const setup = () => {
  const audit: HostComputerUseAuditEntry[] = [];
  const permissions = vi.fn(async () => ({ accessibility: true, screenRecording: true }));
  const approveFocus = vi.fn(async (_target: HostComputerUseTarget, _signal: AbortSignal) => true);
  const approve = vi.fn(async () => true);
  const act = vi.fn(
    async (_target: NativeTarget, _action: unknown, _signal: AbortSignal, _focus: boolean) =>
      undefined,
  );
  const preview = vi.fn(async () => ({
    dataUrl: "data:image/jpeg;base64,AA==",
    width: 2,
    height: 1,
  }));
  const elements = vi.fn<WindowElementsHelper["request"]>(async () => ({ outcome: "pressed" }));
  const closeElements = vi.fn();
  const appendAudit = vi.fn(async (entry: HostComputerUseAuditEntry) => {
    audit.push(entry);
  });
  const approveAgent = vi.fn(async () => true);
  const grants: Array<HostComputerUseGrant | null> = [];
  const writeGrant = vi.fn(async (sealed: string | null) => {
    grants.push(sealed === null ? null : JSON.parse(sealed));
  });
  const closed = new Map<number, () => void>();
  const lifetimes: AbortSignal[] = [];
  let agent: AgentSocketInput | undefined;
  const secrets = new Map<string, string>();
  let windowIds = 0;
  let issuedIds = 0;
  const openAgentSocket = vi.fn(async (socket: AgentSocketInput) => {
    lifetimes.push(socket.signal);
    agent = socket;
    let issued = 0;
    return {
      path: "/tmp/t3-host-test/agent.sock",
      issueToken: () => (issued++ === 0 ? "secret" : "fresh"),
    };
  });
  let stop: (() => void) | undefined;
  const timers = new Set<() => void>();
  const approveMention = vi.fn(
    async (
      _request: { targets: ReadonlyArray<NativeTarget>; threadTitle: string; replaces: unknown },
      _signal: AbortSignal,
    ): Promise<"approved" | "declined" | "not-asked"> => "approved",
  );
  const listTargets = vi.fn(async (): Promise<NativeTarget[]> => [target, otherWindow]);
  const sessionChanged = vi.fn();
  const clock = { now: 100, locked: false };
  const lockListeners = new Set<() => void>();
  const page = new NodeEvents.EventEmitter();
  let ids = 0;
  const service = createHostComputerUse({
    available: true,
    permissions,
    listTargets,
    approveMention,
    mentionId: () => `window_${++ids}`,
    sessionChanged,
    screenLocked: () => clock.locked,
    onScreenLock: (listener) => {
      lockListeners.add(listener);
      return () => void lockListeners.delete(listener);
    },
    approve,
    approveFocus,
    followPage: (gone) => onPageGone(page as never, gone),
    registerStop: (callback) => {
      stop = callback;
      return () => {
        stop = undefined;
      };
    },
    expireAfter: (_, callback) => {
      timers.add(callback);
      return () => void timers.delete(callback);
    },
    act,
    openElements: () => ({ request: elements, close: closeElements }),
    preview,
    approveAgent,
    openAgentSocket,
    writeGrant,
    // Like the real seal, the bearer belongs to the share and not to its list of windows.
    sealGrant: async (grant) => {
      const token = secrets.get(grant.shareId) ?? `thread-secret-${secrets.size + 1}`;
      secrets.set(grant.shareId, token);
      return { text: JSON.stringify(grant), token };
    },
    windowClosed: ({ windowId }) =>
      new Promise<void>((resolve) => void closed.set(windowId, resolve)),
    windowId: () => `w-${++windowIds}`,
    sleep: async () => undefined,
    appendAudit,
    readAudit: async () => audit,
    openPermissions: async () => undefined,
    now: () => clock.now,
    id: () => (issuedIds++ === 0 ? "test-session" : `id-${issuedIds}`),
  });
  return {
    service,
    approve,
    approveFocus,
    approveMention,
    listTargets,
    sessionChanged,
    clock,
    lock: () => {
      clock.locked = true;
      for (const listener of lockListeners) listener();
    },
    /** The id the `@` menu would hold for a window. */
    pick: async (title = target.title) => {
      const apps = await service.listMentionApps!();
      return apps.flatMap((app) => app.windows).find((window) => window.title === title)!.mentionId;
    },
    /** What Electron sends for View > Reload. It sends no `will-navigate`. */
    reload: () => page.emit("did-navigate"),
    stop: () => stop?.(),
    expire: () => {
      for (const callback of timers) callback();
    },
    permissions,
    act,
    elements,
    closeElements,
    preview,
    appendAudit,
    audit,
    approveAgent,
    openAgentSocket,
    writeGrant,
    grants,
    lifetimes,
    closeWindow: (window = target) => closed.get(window.windowId)?.(),
    agent: () => agent!,
    agentLook: (authorization: string, windowId?: string) =>
      agent!.look({
        authorization,
        signal: new AbortController().signal,
        ...(windowId === undefined ? {} : { windowId }),
      }),
    agentAct: (
      action: HostComputerUseAction,
      authorization: string,
      signal = new AbortController().signal,
      windowId?: string,
    ) =>
      agent!.act(action, {
        authorization,
        signal,
        ...(windowId === undefined ? {} : { windowId }),
      }),
  };
};

/** A chat with both windows, mentioned in one message that was sent. */
const setupSeveral = async () => {
  const fixture = setup();
  await fixture.service.setEnabled(true);
  const mentionIds = [await fixture.pick(), await fixture.pick("Other")];
  await expect(fixture.service.shareMentions!({ mentionIds, ...thread })).resolves.toEqual({
    status: "shared",
  });
  await fixture.service.dropMentions!(mentionIds);
  const session = (await fixture.service.getState()).session!;
  const key = { kind: "key", key: "a" } as const;
  return {
    ...fixture,
    sessionId: session.id,
    bearer: "Bearer thread-secret-1",
    press: (windowId?: string, bearer = "Bearer thread-secret-1") =>
      fixture.agentAct(key, bearer, undefined, windowId),
    shared: async () =>
      (await fixture.service.getState()).session?.targets.map(({ id }) => id) ?? [],
    granted: () => fixture.grants.at(-1)?.targets.map(({ id }) => id) ?? null,
  };
};

const THREAD_GONE = /no longer shared|has ended|taken out of this share/;
const WINDOW_GONE = "taken out of this share";

describe("several shared windows", () => {
  it("asks once for every window and sends each action only to the window it names", async () => {
    const f = await setupSeveral();
    expect(f.approveMention).toHaveBeenCalledOnce();
    expect(f.approveMention.mock.calls[0]?.[0].targets).toEqual([target, otherWindow]);
    expect(f.granted()).toEqual(["w-1", "w-2"]);

    await f.press("w-2");
    expect(f.act.mock.lastCall?.[0]).toEqual(otherWindow);
    await f.press("w-1");
    expect(f.act.mock.lastCall?.[0]).toEqual(target);
    f.act.mockClear();
    await expect(f.press()).rejects.toThrow(WINDOW_GONE);
    await expect(f.press("w-9")).rejects.toThrow(WINDOW_GONE);
    expect(f.act).not.toHaveBeenCalled();

    // Control ids read in one window say nothing about another.
    await f.agentLook(f.bearer, "w-1");
    const press = { kind: "press", element: "abcde-1" } as const;
    await expect(f.agentAct(press, f.bearer, undefined, "w-2")).rejects.toThrow("Look again");
    await f.press("w-2");
    await expect(f.agentAct(press, f.bearer, undefined, "w-1")).resolves.toBe("pressed");
  });

  it("adds a later mention without asking again for what the chat has", async () => {
    const f = setup();
    await f.service.setEnabled(true);
    const first = await f.pick();
    await f.service.shareMentions!({ mentionIds: [first], ...thread });
    await f.service.dropMentions!([first]);

    // Two picks of the shared window and two of the new one, in one message.
    const mentionIds = [
      await f.pick(),
      await f.pick("Other"),
      first,
      await f.pick("Other"),
    ] as const;
    f.approveMention.mockResolvedValueOnce("declined");
    await expect(f.service.shareMentions!({ mentionIds, ...thread })).resolves.toEqual({
      status: "declined",
    });
    expect((await f.service.getState()).session?.targets).toHaveLength(1);
    await expect(f.service.shareMentions!({ mentionIds, ...thread })).resolves.toEqual({
      status: "shared",
    });
    expect(f.approveMention.mock.lastCall?.[0]).toMatchObject({
      targets: [{ windowId: 43 }],
      replaces: null,
    });
    const targets = (await f.service.getState()).session?.targets;
    expect(targets).toMatchObject([
      { id: "w-1", windowId: 42 },
      { id: "w-2", windowId: 43 },
    ]);
    // The bearer the chat already uses reaches the new window.
    await f.agentAct({ kind: "key", key: "a" }, "Bearer thread-secret-1", undefined, "w-2");

    // Its message failed, so only the window it added goes. It can be asked for again.
    await f.service.cancelMentions!(mentionIds);
    expect((await f.service.getState()).session?.targets).toMatchObject([{ id: "w-1" }]);
    expect(f.grants.at(-1)?.targets).toHaveLength(1);
    await expect(f.service.shareMentions!({ mentionIds, ...thread })).resolves.toEqual({
      status: "shared",
    });
  });

  it("shares none and names the window that is gone, before and after the question", async () => {
    const f = setup();
    await f.service.setEnabled(true);
    const here = await f.pick();
    const gone = await f.pick("Other");
    const share = () => f.service.shareMentions!({ mentionIds: [here, gone], ...thread });
    f.approveMention.mockImplementationOnce(async () => {
      f.listTargets.mockResolvedValue([target]);
      return "approved";
    });
    await expect(share()).resolves.toEqual({ status: "window-gone", failed: [gone] });
    await expect(share()).resolves.toEqual({ status: "window-gone", failed: [gone] });
    expect(f.approveMention).toHaveBeenCalledOnce();
    expect(f.grants).toEqual([]);
    await expect(f.service.shareMentions!({ mentionIds: [here], ...thread })).resolves.toEqual({
      status: "shared",
    });
  });

  it("shares none when one closes while it is being shared, and keeps what the chat had", async () => {
    const f = setup();
    await f.service.setEnabled(true);
    const share = async (mentionIds: string[]) =>
      f.service.shareMentions!({ mentionIds, ...thread });
    const closeOnWrite = (window: NativeTarget) =>
      f.writeGrant.mockImplementationOnce(async () => {
        f.closeWindow(window);
        await vi.waitFor(async () => {
          const open = (await f.service.getState()).session?.targets ?? [];
          expect(open.map(({ windowId }) => windowId)).not.toContain(window.windowId);
        });
      });
    const here = await f.pick();
    const gone = await f.pick("Other");

    closeOnWrite(otherWindow);
    await expect(share([here, gone])).resolves.toEqual({ status: "window-gone", failed: [gone] });
    expect((await f.service.getState()).session).toBeNull();
    closeOnWrite(target);
    await expect(share([here])).resolves.toEqual({ status: "window-gone", failed: [here] });
    expect(f.grants.at(-1)).toBeNull();

    // The same picks can be asked for again, and only the one that is there stays.
    await expect(share([here])).resolves.toEqual({ status: "shared" });
    closeOnWrite(otherWindow);
    await expect(share([here, gone])).resolves.toEqual({ status: "window-gone", failed: [gone] });
    expect((await f.service.getState()).session?.targets).toMatchObject([{ windowId: 42 }]);
    expect(f.grants.at(-1)?.targets).toHaveLength(1);

    // A window the chat had, named again in the message, closes during the question.
    f.approveMention.mockImplementationOnce(async () => {
      f.closeWindow(target);
      await vi.waitFor(async () => expect((await f.service.getState()).session).toBeNull());
      return "approved";
    });
    await expect(share([here, gone])).resolves.toEqual({ status: "window-gone", failed: [here] });
    expect((await f.service.getState()).session).toBeNull();
  });

  it("cancels the chat's open question when another client stops its share", async () => {
    const f = setup();
    await f.service.setEnabled(true);
    await f.service.shareMentions!({ mentionIds: [await f.pick()], ...thread });
    const more = await f.pick("Other");
    const stopWhileAsked = (windowId?: string) =>
      f.approveMention.mockImplementationOnce(async () => {
        await f.agent().revoke(windowId);
        return "approved";
      });

    stopWhileAsked();
    await expect(f.service.shareMentions!({ mentionIds: [more], ...thread })).resolves.toEqual({
      status: "declined",
    });
    expect(f.approveMention.mock.lastCall?.[1].aborted).toBe(true);
    expect((await f.service.getState()).session).toBeNull();
    expect(f.grants.at(-1)).toBeNull();

    // Stopping its only window ends the share too, so a full Stop after it has nothing left to reach.
    await f.service.shareMentions!({ mentionIds: [await f.pick()], ...thread });
    stopWhileAsked((await f.service.getState()).session?.targets[0].id);
    await expect(f.service.shareMentions!({ mentionIds: [more], ...thread })).resolves.toEqual({
      status: "declined",
    });
    expect((await f.service.getState()).session).toBeNull();

    // Stopping one of several windows keeps the share, and the question with it.
    f.listTargets.mockResolvedValue([
      target,
      otherWindow,
      { ...target, windowId: 44, title: "Third" },
    ]);
    await f.service.shareMentions!({ mentionIds: [await f.pick(), more], ...thread });
    stopWhileAsked((await f.service.getState()).session?.targets[0].id);
    const mentionThird = { mentionIds: [await f.pick("Third")], ...thread };
    await expect(f.service.shareMentions!(mentionThird)).resolves.toEqual({ status: "shared" });
    await f.service.stop();

    // Stopping one chat's share does not answer for another chat.
    await f.service.shareMentions!({ mentionIds: [more], ...thread });
    stopWhileAsked();
    const mentionIds = [await f.pick()];
    await expect(
      f.service.shareMentions!({ mentionIds, threadId: "thread-2", threadTitle: "Docs" }),
    ).resolves.toEqual({ status: "shared" });
  });

  it.each([
    [
      "stopped on this Mac",
      (f: Awaited<ReturnType<typeof setupSeveral>>) =>
        f.service.stopWindow!({ sessionId: f.sessionId, windowId: "w-1" }),
    ],
    [
      "stopped from another client",
      (f: Awaited<ReturnType<typeof setupSeveral>>) => f.agent().revoke("w-1"),
    ],
    ["closed", async (f: Awaited<ReturnType<typeof setupSeveral>>) => f.closeWindow(target)],
  ])("refuses what was queued for a window that is %s, and keeps the other", async (_, end) => {
    const f = await setupSeveral();
    const release = Promise.withResolvers<void>();
    f.act.mockImplementationOnce(() => release.promise.then(() => undefined));
    const running = f.press("w-2");
    await vi.waitFor(() => expect(f.act).toHaveBeenCalledOnce());
    const queued = expect(f.press("w-1")).rejects.toThrow(WINDOW_GONE);
    await end(f);
    await vi.waitFor(async () => expect(await f.shared()).toEqual(["w-2"]));
    release.resolve();
    await expect(running).resolves.toBe("in-front");
    await queued;
    expect(f.act).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.granted()).toEqual(["w-2"]));

    // A call without a window worked before the second one joined. It must not reach what is left.
    await expect(f.press()).rejects.toThrow(WINDOW_GONE);
    // An earlier grant of this share still names the stopped window and opens the same bearer.
    await expect(f.press("w-1")).rejects.toThrow(WINDOW_GONE);
    expect(f.act).toHaveBeenCalledOnce();
    await f.press("w-2");

    // Sharing it again gives it a new id, so the old one stays dead.
    f.listTargets.mockResolvedValue([target, otherWindow]);
    await f.service.shareMentions!({ mentionIds: [await f.pick()], ...thread });
    expect(await f.shared()).toEqual(["w-2", "w-3"]);
    await expect(f.press("w-1")).rejects.toThrow(WINDOW_GONE);
  });

  it("cuts off input running in a window that is stopped, and only there", async () => {
    const f = await setupSeveral();
    const started = Promise.withResolvers<void>();
    f.act.mockImplementationOnce((_target, _action, signal) => {
      started.resolve();
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("killed"))),
      );
    });
    const typing = expect(f.press("w-1")).rejects.toThrow("may have happened");
    await started.promise;
    const next = f.press("w-2");
    await f.service.stopWindow!({ sessionId: f.sessionId, windowId: "w-1" });
    await typing;
    await expect(next).resolves.toBe("in-front");
  });

  it.each([
    ["Stop all", async (f: Awaited<ReturnType<typeof setupSeveral>>) => f.service.stop()],
    ["Command-Shift-Escape", async (f: Awaited<ReturnType<typeof setupSeveral>>) => f.stop()],
    [
      "stopping each window",
      async (f: Awaited<ReturnType<typeof setupSeveral>>) => {
        for (const windowId of ["w-1", "w-2"]) {
          await f.service.stopWindow!({ sessionId: f.sessionId, windowId });
        }
      },
    ],
    [
      "another chat's share",
      async (f: Awaited<ReturnType<typeof setupSeveral>>) => {
        const mentionIds = [await f.pick()];
        await f.service.shareMentions!({ mentionIds, threadId: "thread-2", threadTitle: "Docs" });
        expect(f.approveMention.mock.lastCall?.[0]).toMatchObject({
          targets: [{ windowId: 42 }],
          replaces: { names: ["Fixture App", "Fixture App"], threadTitle: "Fix" },
        });
      },
    ],
  ])("kills the bearer for every window after %s", async (_, end) => {
    const f = await setupSeveral();
    const { access } = f.agent();
    expect(access(f.bearer)).toBe("thread");
    await end(f);
    expect(access(f.bearer)).toBeNull();
    for (const windowId of ["w-1", "w-2", "w-3", undefined]) {
      await expect(f.press(windowId)).rejects.toThrow(THREAD_GONE);
    }
    expect(f.act).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.grants.at(-1)?.threadId).not.toBe("thread-1"));
  });

  it("copies instructions for each window, which end with it alone", async () => {
    const f = await setupSeveral();
    await expect(f.service.agentInstructions!(f.sessionId)).rejects.toThrow(WINDOW_GONE);
    await f.service.agentInstructions!(f.sessionId, "w-1");
    expect(f.approveAgent).toHaveBeenLastCalledWith(
      [target],
      { kind: "instructions" },
      expect.any(AbortSignal),
    );
    // Naming another window changes nothing: the approval was for this one.
    await f.press("w-2", "Bearer secret");
    expect(f.act.mock.lastCall?.[0]).toEqual(target);
    await f.service.agentInstructions!(f.sessionId, "w-2");
    await f.press("w-2", "Bearer secret");
    expect(f.act.mock.lastCall?.[0]).toEqual(target);
    await f.service.stopWindow!({ sessionId: f.sessionId, windowId: "w-1" });
    expect(f.agent().access("Bearer secret")).toBeNull();
    expect(f.agent().access("Bearer fresh")).toBe("instructions");
    expect(f.agent().access(f.bearer)).toBe("thread");
  });
});

describe("host computer use", () => {
  it("requires opt-in, the discovered window and explicit approval", async () => {
    const { service, approve, act, audit } = setup();
    await expect(service.start(target)).rejects.toThrow("off");
    await service.setEnabled(true);
    await expect(service.start({ ...target, windowId: 9 })).rejects.toThrow("no longer available");
    approve.mockResolvedValueOnce(false);
    await expect(service.start(target)).resolves.toBeNull();
    await expect(
      service.act({ sessionId: "test-session", action: { kind: "type", text: "no" } }),
    ).rejects.toThrow("ended");
    expect(act).not.toHaveBeenCalled();
    expect(audit).toMatchObject([{ operation: "start", outcome: "denied" }]);
  });

  it("targets the approved window and commits redacted audit metadata before input", async () => {
    const { service, act, appendAudit, audit } = setup();
    await service.setEnabled(true);
    const session = await service.start(target);
    expect(session?.targets[0]).not.toHaveProperty("launchedAt");
    const action = { kind: "paste", text: "private text" } as const;
    appendAudit.mockRejectedValueOnce(new Error("Disk unavailable"));
    await expect(service.act({ sessionId: "test-session", action })).rejects.toThrow("Disk");
    expect(act).not.toHaveBeenCalled();
    await service.act({ sessionId: "test-session", action });
    expect(act).toHaveBeenCalledWith(target, action, expect.any(AbortSignal), true);
    expect(audit).toMatchObject([
      { operation: "start", outcome: "approved" },
      { operation: "paste", outcome: "attempted" },
      { operation: "paste", outcome: "completed" },
    ]);
    expect(JSON.stringify(audit)).not.toContain("private text");
  });

  it("asks before each agent focus and drops the answer if Stop won", async () => {
    const fixture = setup();
    const { service, approveFocus, act, agentAct } = fixture;
    await service.setEnabled(true);
    await service.start(target);
    await service.agentInstructions!("test-session");
    const request = () => agentAct({ kind: "focus" }, "Bearer secret");
    approveFocus.mockResolvedValueOnce(false);
    await expect(request()).rejects.toThrow("did not approve");
    expect(act).not.toHaveBeenCalled();
    await request();
    expect(act).toHaveBeenCalledExactlyOnceWith(
      target,
      { kind: "focus" },
      expect.any(AbortSignal),
      true,
    );
    approveFocus.mockImplementationOnce(async () => {
      fixture.stop();
      return true;
    });
    await expect(request()).rejects.toThrow("ended");
    expect(act).toHaveBeenCalledOnce();
  });

  it("presses and sets through the elements helper, never through input that needs the front", async () => {
    const { service, act, elements, agentAct, agentLook, audit } = setup();
    await service.setEnabled(true);
    await service.start(target);
    await service.agentInstructions!("test-session");
    const bearer = "Bearer secret";
    await agentLook(bearer);
    await expect(agentAct({ kind: "press", element: "abcde-1" }, bearer)).resolves.toBe("pressed");
    expect(elements).toHaveBeenLastCalledWith(
      { operation: "press", element: "abcde-1" },
      expect.any(AbortSignal),
    );
    elements.mockResolvedValueOnce({ outcome: "submitted" });
    await expect(agentAct({ kind: "submit", element: "abcde-3" }, bearer)).resolves.toBe(
      "submitted",
    );
    expect(elements).toHaveBeenLastCalledWith(
      { operation: "submit", element: "abcde-3" },
      expect.any(AbortSignal),
    );
    expect(audit.at(-1)).toMatchObject({ operation: "submit", outcome: "completed" });
    elements.mockResolvedValueOnce({ error: "That control changed." });
    const set = { kind: "set", element: "abcde-2", text: "private text" } as const;
    await expect(agentAct(set, bearer)).rejects.toThrow("That control changed.");
    expect(act).not.toHaveBeenCalled();
    expect(JSON.stringify(audit)).not.toContain("private text");
    expect(audit.slice(-2)).toMatchObject([
      { operation: "set", outcome: "attempted" },
      { operation: "set", outcome: "failed" },
    ]);

    // An agent can still take a screenshot of a window whose controls it cannot use.
    elements.mockResolvedValueOnce({ error: "This window shows web content." });
    await expect(agentLook(bearer)).resolves.toContain("This window shows web content.");
    await expect(agentAct({ kind: "key", key: "a" }, bearer)).resolves.toBe("in-front");
  });

  it("kills the elements helper with the request it was asked, and forgets its answer", async () => {
    const started: NodeChildProcess.ChildProcessWithoutNullStreams[] = [];
    const lifetime = new AbortController();
    const signalAtClose = (child: NodeChildProcess.ChildProcess) =>
      new Promise((resolve) => child.once("close", (_code, signal) => resolve(signal)));
    // Answers a look with its own process id and never answers a press.
    const script = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      if (JSON.parse(line).operation === "look") console.log(JSON.stringify({ controls: String(process.pid) }));
      else if (JSON.parse(line).operation === "set") console.log(JSON.stringify({ error: "Allow.", missingPermission: true }));
      else console.error("asked");
    })`;
    const helper = openWindowElements(
      () => {
        const child = NodeChildProcess.spawn(process.execPath, ["-e", script], { stdio: "pipe" });
        started.push(child);
        return child;
      },
      target,
      lifetime.signal,
    );
    const look = () => helper.request({ operation: "look" }, new AbortController().signal);
    const first = await look();
    expect(await look()).toEqual(first);

    await expect(
      helper.request(
        { operation: "set", element: "abcde-1", text: "a" },
        new AbortController().signal,
      ),
    ).rejects.toThrow(MissingPermissionError);
    expect(await look()).not.toEqual(first);

    const stop = new AbortController();
    const press = helper.request({ operation: "press", element: "abcde-1" }, stop.signal);
    await new Promise((resolve) => started[1]!.stderr.once("data", resolve));
    const closed = signalAtClose(started[1]!);
    stop.abort(new Error("Stopped."));
    await expect(press).rejects.toThrow("Stopped.");
    expect(await closed).toBe("SIGKILL");

    expect(await look()).not.toEqual(first);
    const idle = signalAtClose(started[2]!);
    helper.close();
    expect(await idle).toBe("SIGKILL");

    await look();
    const ended = signalAtClose(started[3]!);
    lifetime.abort(new Error("Ended."));
    expect(await ended).toBe("SIGKILL");
    await expect(look()).rejects.toThrow("Ended.");
    expect(started).toHaveLength(4);
  });

  it("ends the idle elements helper with the lock or the access that read it, not the session", async () => {
    const fixture = setup();
    const { service, elements, closeElements, agentAct, agentLook } = fixture;
    await service.setEnabled(true);
    await service.start(target);
    await service.agentInstructions!("test-session");
    const share = { sessionId: "test-session", ...thread };
    await service.shareWithThread!(share);
    const press = { kind: "press", element: "abcde-1" } as const;

    await agentLook("Bearer thread-secret-1");
    fixture.lock();
    expect(closeElements).toHaveBeenCalledOnce();
    fixture.clock.locked = false;
    await expect(agentAct(press, "Bearer thread-secret-1")).rejects.toThrow("Look again");
    expect((await service.getState()).session?.threadId).toBe("thread-1");

    await agentLook("Bearer thread-secret-1");
    closeElements.mockClear();
    await service.stopSharing!("test-session");
    expect(closeElements).toHaveBeenCalledOnce();
    expect((await service.getState()).session).not.toBeNull();

    // The copied instructions still hold access, so what they read outlives the thread's share.
    await service.shareWithThread!(share);
    await agentLook("Bearer secret");
    elements.mockClear();
    await expect(agentAct(press, "Bearer thread-secret-2")).rejects.toThrow("Look again");
    expect(elements).not.toHaveBeenCalled();
    closeElements.mockClear();
    await service.shareWithThread!({ ...share, threadId: "thread-2" });
    expect(closeElements).not.toHaveBeenCalled();
    await expect(agentAct(press, "Bearer secret")).resolves.toBe("pressed");
    fixture.expire();
    expect(closeElements).toHaveBeenCalledOnce();
  });

  it("drops control ids before an action in front, even one that fails", async () => {
    const { service, act, elements, closeElements, agentAct, agentLook } = setup();
    await service.setEnabled(true);
    await service.start(target);
    await service.agentInstructions!("test-session");
    const bearer = "Bearer secret";
    const key = { kind: "key", key: "a" } as const;
    await agentLook(bearer);
    act.mockImplementationOnce(async () => {
      expect(closeElements).toHaveBeenCalledOnce();
      throw new Error("Not in front.");
    });
    await expect(agentAct(key, bearer)).rejects.toThrow("Not in front.");
    elements.mockClear();
    for (const action of [
      { kind: "press", element: "abcde-1" },
      { kind: "set", element: "abcde-2", text: "x" },
      { kind: "submit", element: "abcde-2" },
      { kind: "adjust", element: "abcde-2", value: 0.25 },
    ] as const) {
      await expect(agentAct(action, bearer)).rejects.toThrow("Look again");
    }
    expect(elements).not.toHaveBeenCalled();

    await agentLook(bearer);
    await expect(agentAct({ kind: "press", element: "abcde-3" }, bearer)).resolves.toBe("pressed");
    // The user's own input from the live view changes the window too.
    await service.act({ sessionId: "test-session", action: key });
    await expect(agentAct({ kind: "press", element: "abcde-3" }, bearer)).rejects.toThrow(
      "Look again",
    );
  });

  it("cancels in-flight native input before reporting the session stopped", async () => {
    const { service, act, stop } = setup();
    const entered = Promise.withResolvers<void>();
    act.mockImplementationOnce(async (_target, _action, signal) => {
      entered.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      signal.throwIfAborted();
    });
    await service.setEnabled(true);
    await service.start(target);
    const action = service.act({ sessionId: "test-session", action: { kind: "type", text: "x" } });
    const outcome = expect(action).rejects.toThrow();
    await entered.promise;
    stop();
    await outcome;
    expect((await service.getState()).session).toBeNull();
  });

  it.each(["stop", "expire", "permission revoke"] as const)(
    "revokes input and preview after %s",
    async (reason) => {
      const fixture = setup();
      await fixture.service.setEnabled(true);
      await fixture.service.start(target);
      const sessionId = "test-session";
      if (reason === "permission revoke") {
        fixture.permissions.mockResolvedValue({ accessibility: true, screenRecording: false });
      } else {
        fixture[reason]();
      }
      expect((await fixture.service.getState()).session).toBeNull();
      await expect(fixture.service.preview(sessionId)).rejects.toThrow("ended");
      expect(fixture.preview).not.toHaveBeenCalled();
      expect(fixture.audit.at(-1)).toMatchObject({ operation: "stop", outcome: "stopped" });
    },
  );

  it("shares with a thread only after native approval and revokes the grant on stop", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    await fixture.service.start(target);
    const share = { sessionId: "test-session", threadId: "thread-1", threadTitle: "Fix" };

    fixture.approveAgent.mockResolvedValueOnce(false);
    await expect(fixture.service.shareWithThread!(share)).resolves.toBe(false);
    expect(fixture.grants).toEqual([]);

    await expect(fixture.service.shareWithThread!(share)).resolves.toBe(true);
    expect(fixture.approveAgent).toHaveBeenLastCalledWith(
      [target],
      { kind: "thread", title: "Fix" },
      expect.any(AbortSignal),
    );
    expect(fixture.grants).toEqual([
      {
        shareId: "id-2",
        threadId: "thread-1",
        socketPath: "/tmp/t3-host-test/agent.sock",
        targets: [{ id: "w-1", name: "Fixture App", bundleId: "test.fixture", title: "Document" }],
      },
    ]);
    expect((await fixture.service.getState()).session?.threadId).toBe("thread-1");

    // Another thread asks again but reuses the session's one socket.
    await fixture.service.shareWithThread!({ ...share, threadId: "thread-2" });
    expect(fixture.approveAgent).toHaveBeenCalledTimes(3);
    expect(fixture.openAgentSocket).toHaveBeenCalledOnce();

    // A thread's approval does not cover instructions anyone could hold.
    await fixture.service.agentInstructions!("test-session");
    expect(fixture.approveAgent).toHaveBeenLastCalledWith(
      [target],
      { kind: "instructions" },
      expect.any(AbortSignal),
    );

    fixture.stop();
    await vi.waitFor(() => expect(fixture.grants.at(-1)).toBeNull());
    expect(fixture.lifetimes[0]?.aborted).toBe(true);
    expect(fixture.audit.filter((entry) => entry.operation === "agent-access")).toMatchObject([
      { outcome: "attempted" },
      { outcome: "denied" },
      { outcome: "attempted" },
      { outcome: "approved" },
      { outcome: "attempted" },
      { outcome: "approved" },
      { outcome: "attempted" },
      { outcome: "approved" },
    ]);
  });

  it("runs the live view and an agent's input in turn instead of refusing one", async () => {
    const fixture = setup();
    const release = Promise.withResolvers<void>();
    fixture.act.mockImplementationOnce(async () => {
      await release.promise;
    });
    await fixture.service.setEnabled(true);
    await fixture.service.start(target);
    const input = fixture.service.act({
      sessionId: "test-session",
      action: { kind: "key", key: "return" },
    });
    const frame = fixture.service.preview("test-session");
    await Promise.resolve();
    expect(fixture.preview).not.toHaveBeenCalled();
    release.resolve();
    await expect(input).resolves.toBeUndefined();
    await expect(frame).resolves.toMatchObject({ width: 2 });
  });

  it.each([
    ["unsharing", (f: ReturnType<typeof setup>) => f.service.stopSharing!("test-session")],
    ["the server revoking the share", (f: ReturnType<typeof setup>) => f.agent().revoke()],
    ["the window closing", async (f: ReturnType<typeof setup>) => f.closeWindow()],
    ["the agent's turn stopping", undefined],
  ])("cuts off an agent's running input on %s", async (_, end) => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    await fixture.service.start(target);
    await fixture.service.shareWithThread!({
      sessionId: "test-session",
      threadId: "thread-1",
      threadTitle: "Fix",
    });
    const started = Promise.withResolvers<AbortSignal>();
    fixture.act.mockImplementationOnce((_target, _action, signal) => {
      started.resolve(signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("killed"))),
      );
    });
    const hangup = new AbortController();
    const typing = fixture.agentAct(
      { kind: "type", text: "long text" },
      "Bearer thread-secret-1",
      hangup.signal,
    );
    const outcome = expect(typing).rejects.toThrow("may have happened");
    await started.promise;
    if (end) await end(fixture);
    else hangup.abort();
    await outcome;
    if (end) {
      expect(fixture.grants.at(-1)).toBeNull();
      await expect(
        fixture.agentAct({ kind: "key", key: "a" }, "Bearer thread-secret-1"),
      ).rejects.toThrow(/no longer shared|has ended/);
    }
    expect(fixture.act).toHaveBeenCalledOnce();
  });

  it("drops an agent's queued input once the session moves to another thread", async () => {
    const fixture = setup();
    const release = Promise.withResolvers<void>();
    await fixture.service.setEnabled(true);
    await fixture.service.start(target);
    const share = { sessionId: "test-session", threadId: "thread-1", threadTitle: "Fix" };
    await fixture.service.shareWithThread!(share);
    fixture.preview.mockImplementationOnce(async () => {
      await release.promise;
      return { dataUrl: "data:image/jpeg;base64,", width: 1, height: 1 };
    });
    const frame = fixture.service.preview("test-session");
    const queued = fixture.agentAct({ kind: "key", key: "return" }, "Bearer thread-secret-1");
    await Promise.resolve();
    const handoff = fixture.service.shareWithThread!({ ...share, threadId: "thread-2" });
    await vi.waitFor(() => expect(fixture.approveAgent).toHaveBeenCalledTimes(2));
    // The first thread is cut off before the second one's grant is published.
    await vi.waitFor(() => expect(fixture.grants).toHaveLength(2));
    expect(fixture.grants.at(-1)).toBeNull();
    release.resolve();
    await frame;
    await expect(handoff).resolves.toBe(true);
    await expect(queued).rejects.toThrow("no longer shared");
    expect(fixture.act).not.toHaveBeenCalled();
  });

  it("shares a mentioned window after one question and without giving its identity away", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    const listed = await fixture.service.listMentionApps!();
    expect(listed).toEqual([
      {
        name: "Fixture App",
        windows: [
          { mentionId: "window_1", title: "Document" },
          { mentionId: "window_2", title: "Other" },
        ],
      },
    ]);

    // The title may change before the message is sent. The window is still the one picked.
    fixture.listTargets.mockResolvedValue([{ ...target, title: "Document — Edited" }]);
    await expect(
      fixture.service.shareMentions!({ mentionIds: ["window_1"], ...thread }),
    ).resolves.toEqual({ status: "shared" });
    expect(fixture.approveMention).toHaveBeenCalledOnce();
    expect(fixture.approveMention.mock.calls[0]?.[0]).toMatchObject({
      targets: [{ windowId: 42, title: "Document — Edited" }],
      threadTitle: "Fix",
      replaces: null,
    });
    expect(fixture.approve).not.toHaveBeenCalled();
    expect(fixture.approveAgent).not.toHaveBeenCalled();
    expect(fixture.grants.at(-1)).toMatchObject({ threadId: "thread-1" });
    expect(fixture.sessionChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "thread-1" }),
    );
    expect(fixture.audit).toMatchObject([
      { operation: "start", outcome: "approved" },
      { operation: "agent-access", outcome: "approved" },
    ]);

    // Picking the shared window again asks nothing. An id that was used up can't share it elsewhere.
    fixture.listTargets.mockResolvedValue([target]);
    const again = await fixture.pick();
    await expect(
      fixture.service.shareMentions!({ mentionIds: [again], ...thread }),
    ).resolves.toEqual({ status: "already-shared" });
    // Its message may still fail to send. Trying again works, and the share it joined stays.
    await fixture.service.cancelMentions!([again]);
    await expect(
      fixture.service.shareMentions!({ mentionIds: [again], ...thread }),
    ).resolves.toEqual({ status: "already-shared" });
    await fixture.service.dropMentions!([again]);
    expect((await fixture.service.getState()).session?.threadId).toBe("thread-1");
    await expect(
      fixture.service.shareMentions!({
        mentionIds: ["window_1"],
        threadId: "thread-2",
        threadTitle: "Other",
      }),
    ).resolves.toEqual({ status: "not-picked", failed: ["window_1"] });
    expect(fixture.approveMention).toHaveBeenCalledOnce();
  });

  it.each([
    ["an id nothing was picked under", "not-picked", async () => ["window_made-up"]],
    [
      "a pick whose message went out without sharing",
      "not-picked",
      async (f: ReturnType<typeof setup>) => {
        const id = await f.pick();
        await f.service.dropMentions!([id]);
        return [id];
      },
    ],
    [
      "a pick from before computer use was turned off",
      "not-picked",
      async (f: ReturnType<typeof setup>) => {
        const id = await f.pick();
        await f.service.setEnabled(false);
        await f.service.setEnabled(true);
        return [id];
      },
    ],
    [
      "a window id that another app launch now uses",
      "window-gone",
      async (f: ReturnType<typeof setup>) => {
        const id = await f.pick();
        f.listTargets.mockResolvedValue([{ ...target, launchedAt: 101 }]);
        return [id];
      },
    ],
    [
      "computer use being off",
      "off",
      async (f: ReturnType<typeof setup>) => {
        const id = await f.pick();
        await f.service.setEnabled(false);
        return [id];
      },
    ],
    [
      "a missing permission",
      "permissions",
      async (f: ReturnType<typeof setup>) => {
        const id = await f.pick();
        f.permissions.mockResolvedValue({ accessibility: false, screenRecording: true });
        return [id];
      },
    ],
  ])("asks nobody and shares nothing for %s", async (_, status, prepare) => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    const mentionIds = await prepare(fixture);
    await expect(fixture.service.shareMentions!({ mentionIds, ...thread })).resolves.toMatchObject({
      status,
    });
    expect(fixture.approveMention).not.toHaveBeenCalled();
    expect(fixture.grants).toEqual([]);
  });

  it.each([
    [
      "input in front",
      async (f: ReturnType<typeof setup>, bearer: string) => {
        f.act.mockRejectedValueOnce(
          new MissingPermissionError({ message: "Allow Accessibility." }),
        );
        await expect(f.agentAct({ kind: "key", key: "a" }, bearer)).rejects.toThrow("Allow");
      },
    ],
    [
      "a look",
      async (f: ReturnType<typeof setup>, bearer: string) => {
        f.elements.mockRejectedValueOnce(
          new MissingPermissionError({ message: "Allow Accessibility." }),
        );
        await expect(f.agentLook(bearer)).rejects.toThrow("Allow");
      },
    ],
    [
      "listing windows",
      async (f: ReturnType<typeof setup>) => {
        f.listTargets.mockRejectedValueOnce(
          new MissingPermissionError({ message: "Allow Accessibility." }),
        );
        await expect(f.service.listTargets()).rejects.toThrow("Allow");
      },
    ],
    [
      "a mention",
      async (f: ReturnType<typeof setup>) => {
        const mentionIds = [await f.pick()];
        f.permissions.mockResolvedValueOnce({ accessibility: true, screenRecording: false });
        await expect(f.service.shareMentions!({ mentionIds, ...thread })).resolves.toEqual({
          status: "permissions",
        });
      },
    ],
  ])("ends the share when %s finds a permission missing, though it is back", async (_, find) => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    await fixture.service.shareMentions!({ mentionIds: [await fixture.pick()], ...thread });
    await find(fixture, "Bearer thread-secret-1");
    expect((await fixture.service.getState()).session).toBeNull();
    expect(fixture.grants.at(-1)).toBeNull();
  });

  it("keeps the current share until its replacement is approved", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    await fixture.service.shareMentions!({ mentionIds: [await fixture.pick()], ...thread });
    const other = await fixture.pick("Other");
    const second = { mentionIds: [other], threadId: "thread-2", threadTitle: "Docs" };

    fixture.approveMention.mockResolvedValueOnce("declined");
    await expect(fixture.service.shareMentions!(second)).resolves.toEqual({ status: "declined" });
    expect(fixture.approveMention.mock.lastCall?.[0]).toMatchObject({
      replaces: { names: ["Fixture App"], threadTitle: "Fix" },
    });
    expect((await fixture.service.getState()).session?.threadId).toBe("thread-1");
    await fixture.agentAct({ kind: "key", key: "a" }, "Bearer thread-secret-1");

    // Declining keeps the message, so its mention can ask again.
    await expect(fixture.service.shareMentions!(second)).resolves.toEqual({ status: "shared" });
    expect(fixture.lifetimes[0]?.aborted).toBe(true);
    expect((await fixture.service.getState()).session).toMatchObject({
      threadId: "thread-2",
      targets: [{ windowId: 43 }],
    });
  });

  it.each([
    ["the window closes", "window-gone"],
    ["computer use is stopped", null],
    ["the page reloads", null],
  ] as const)("shares nothing when %s while the question is open", async (reason, status) => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    const id = await fixture.pick();
    fixture.approveMention.mockImplementationOnce(async () => {
      if (status) fixture.listTargets.mockResolvedValue([otherWindow]);
      else if (reason === "the page reloads") fixture.reload();
      else await fixture.service.stop();
      return "approved";
    });
    const result = fixture.service.shareMentions!({ mentionIds: [id], ...thread });
    if (status) await expect(result).resolves.toEqual({ status, failed: [id] });
    else await expect(result).resolves.toEqual({ status: "declined" });
    expect((await fixture.service.getState()).session).toBeNull();
    expect(fixture.grants).toEqual([]);
  });

  it("ends the share of a message that failed to send, and lets it ask again", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    const id = await fixture.pick();
    await fixture.service.shareMentions!({ mentionIds: [id], ...thread });
    await fixture.service.cancelMentions!([id]);
    expect((await fixture.service.getState()).session).toBeNull();
    expect(fixture.grants.at(-1)).toBeNull();
    await expect(fixture.service.shareMentions!({ mentionIds: [id], ...thread })).resolves.toEqual({
      status: "shared",
    });
    expect(fixture.approveMention).toHaveBeenCalledTimes(2);

    // Once the message is sent, giving it up again must not end the share.
    await fixture.service.dropMentions!([id]);
    await fixture.service.cancelMentions!([id]);
    expect((await fixture.service.getState()).session?.threadId).toBe("thread-1");
  });

  it("ends a share with the page, before or after its message is sent", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    for (const sent of [false, true]) {
      const id = await fixture.pick();
      await fixture.service.shareMentions!({ mentionIds: [id], ...thread });
      if (sent) await fixture.service.dropMentions!([id]);
      fixture.reload();
      expect((await fixture.service.getState()).session).toBeNull();
      expect(fixture.lifetimes.at(-1)?.aborted).toBe(true);
      expect(fixture.grants.at(-1)).toBeNull();
    }
  });

  it("asks in the main window or a chat it popped out, and nowhere else", () => {
    const window = (opener: unknown, visible = true) => ({
      isVisible: () => visible,
      webContents: { opener: opener as null },
    });
    const main = window(null);
    const frames = new Map<unknown, unknown>([["main frame", main.webContents]]);
    const ask = (focused: typeof main | null) =>
      windowToAskIn(main, focused, (frame) => frames.get(frame));
    const popout = window("main frame");
    expect(ask(main)).toBe(main);
    expect(ask(popout)).toBe(popout);
    for (const other of [null, window(null), window("other frame"), window("main frame", false)]) {
      expect(ask(other)).toBeNull();
    }
  });

  it("cancels a question when its window closes, so the next one can be asked", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    const id = await fixture.pick();
    const popout = new NodeEvents.EventEmitter();
    const share = () => fixture.service.shareMentions!({ mentionIds: [id], ...thread });
    const asked = Promise.withResolvers<void>();
    fixture.approveMention.mockImplementationOnce(
      async () =>
        (await askWhileOpen(popout as never, () => {
          asked.resolve();
          return new Promise<"approved">(() => undefined);
        })) ?? "declined",
    );
    const first = share();
    await asked.promise;
    popout.emit("closed");
    expect(await first).toEqual({ status: "declined" });
    expect(await share()).toEqual({ status: "shared" });
    expect(await askWhileOpen(popout as never, async () => "approved")).toBe("approved");
    expect(popout.listenerCount("closed")).toBe(0);
  });

  it("limits a session by time only while no thread has it", async () => {
    const fixture = setup();
    const minutes = (count: number) => count * 60_000;
    await fixture.service.setEnabled(true);
    await fixture.service.start(target);
    expect((await fixture.service.getState()).session).toHaveProperty("expiresAt");
    await fixture.service.shareWithThread!({ sessionId: "test-session", ...thread });
    await fixture.service.agentInstructions!("test-session");

    fixture.expire();
    fixture.clock.now += minutes(600);
    const shared = (await fixture.service.getState()).session;
    expect(shared?.threadId).toBe("thread-1");
    expect(shared).not.toHaveProperty("expiresAt");
    await fixture.agentAct({ kind: "key", key: "a" }, "Bearer thread-secret-1");
    // Copied instructions were approved for a short time, whatever the thread's share does.
    expect(fixture.agent().access("Bearer secret")).toBeNull();
    await fixture.service.agentInstructions!("test-session");
    expect(fixture.agent().access("Bearer secret")).toBeNull();
    expect(fixture.agent().access("Bearer fresh")).toBe("instructions");
    fixture.approveFocus.mockImplementationOnce(async () => {
      fixture.expire();
      return true;
    });
    await expect(fixture.agentAct({ kind: "focus" }, "Bearer fresh")).rejects.toThrow("has ended");
    expect(fixture.approveFocus.mock.lastCall?.[1].aborted).toBe(true);
    expect(fixture.agent().access("Bearer thread-secret-1")).toBe("thread");

    await fixture.service.stopSharing!("test-session");
    expect((await fixture.service.getState()).session).toHaveProperty("expiresAt");
    fixture.clock.now += minutes(HOST_COMPUTER_USE_UNSHARED_MINUTES);
    expect((await fixture.service.getState()).session).toBeNull();
  });

  it("looks and acts only while the screen is unlocked, and keeps the share", async () => {
    const fixture = setup();
    await fixture.service.setEnabled(true);
    await fixture.service.shareMentions!({ mentionIds: [await fixture.pick()], ...thread });
    const started = Promise.withResolvers<void>();
    fixture.act.mockImplementationOnce((_target, _action, signal) => {
      started.resolve();
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("killed"))),
      );
    });
    const bearer = "Bearer thread-secret-1";
    const typing = expect(
      fixture.agentAct({ kind: "type", text: "long text" }, bearer),
    ).rejects.toThrow(/may have happened.*screen is locked/);
    await started.promise;
    fixture.lock();
    await typing;
    await expect(
      fixture.agent().preview({ authorization: bearer, signal: new AbortController().signal }),
    ).rejects.toThrow("screen is locked");
    expect(fixture.preview).not.toHaveBeenCalled();

    fixture.clock.locked = false;
    await fixture.agentAct({ kind: "key", key: "a" }, bearer);
    expect((await fixture.service.getState()).session?.threadId).toBe("thread-1");
  });
});
