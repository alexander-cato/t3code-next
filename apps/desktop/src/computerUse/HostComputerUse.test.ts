import { describe, expect, it, vi } from "vite-plus/test";
import type { HostComputerUseAuditEntry } from "@t3tools/contracts";
import { createHostComputerUse, type NativeTarget } from "./HostComputerUse.ts";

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
});
