import type {
  HostComputerUseAction,
  HostComputerUseAuditEntry,
  HostComputerUseGrant,
} from "@t3tools/contracts/hostComputerUse";

import { describe, expect, it, vi } from "vite-plus/test";

import { createHostComputerUse, type NativeTarget } from "./HostComputerUse.ts";
import type { AgentSocketInput } from "./HostComputerUseAgent.ts";

const target: NativeTarget = {
  pid: 135,
  windowId: 42,
  name: "Fixture App",
  bundleId: "test.fixture",
  title: "Document",
  launchedAt: 100,
};

const setup = () => {
  const audit: HostComputerUseAuditEntry[] = [];
  const permissions = vi.fn(async () => ({ accessibility: true, screenRecording: true }));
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
  const appendAudit = vi.fn(async (entry: HostComputerUseAuditEntry) => {
    audit.push(entry);
  });
  const approveAgent = vi.fn(async () => true);
  const grants: Array<HostComputerUseGrant | null> = [];
  const writeGrant = vi.fn(async (sealed: string | null) => {
    grants.push(sealed === null ? null : JSON.parse(sealed));
  });
  const closed = Promise.withResolvers<void>();
  const lifetimes: AbortSignal[] = [];
  let agent: AgentSocketInput | undefined;
  let secrets = 0;
  const openAgentSocket = vi.fn(async (socket: AgentSocketInput) => {
    lifetimes.push(socket.signal);
    agent = socket;
    return { path: "/tmp/t3-host-test/agent.sock", token: "secret" };
  });
  let stop: (() => void) | undefined;
  let expire: (() => void) | undefined;
  const service = createHostComputerUse({
    available: true,
    permissions,
    listTargets: async () => [target],
    approve,
    registerStop: (callback) => {
      stop = callback;
      return () => {
        stop = undefined;
      };
    },
    expireAfter: (_, callback) => {
      expire = callback;
      return () => {
        expire = undefined;
      };
    },
    act,
    preview,
    approveAgent,
    openAgentSocket,
    writeGrant,
    sealGrant: async (grant) => ({
      text: JSON.stringify(grant),
      token: `thread-secret-${++secrets}`,
    }),
    windowClosed: () => closed.promise,
    sleep: async () => undefined,
    appendAudit,
    readAudit: async () => audit,
    openPermissions: async () => undefined,
    now: () => 100,
    id: () => "test-session",
  });
  return {
    service,
    approve,
    stop: () => stop?.(),
    expire: () => expire?.(),
    permissions,
    act,
    preview,
    appendAudit,
    audit,
    approveAgent,
    openAgentSocket,
    grants,
    lifetimes,
    closeWindow: () => closed.resolve(),
    agent: () => agent!,
    agentAct: (
      action: HostComputerUseAction,
      authorization: string,
      signal = new AbortController().signal,
    ) => agent!.act(action, { authorization, signal }),
  };
};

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
    expect(session?.target).not.toHaveProperty("launchedAt");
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
      target,
      { kind: "thread", title: "Fix" },
      expect.any(AbortSignal),
    );
    expect(fixture.grants).toEqual([
      {
        shareId: "test-session",
        threadId: "thread-1",
        socketPath: "/tmp/t3-host-test/agent.sock",
        expiresAt: expect.any(String),
        target: { name: "Fixture App", bundleId: "test.fixture", title: "Document" },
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
      target,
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
    const outcome = expect(typing).rejects.toThrow("killed");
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
});
