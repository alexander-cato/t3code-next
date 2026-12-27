import type {
  HostComputerUseSession,
  HostComputerUseState,
} from "@t3tools/contracts/hostComputerUse";
import { describe, expect, it } from "vite-plus/test";

import {
  computerUseTargetLabel,
  computerUseUnavailableMessage,
  liveComputerUseSession,
  missingComputerUsePermissions,
} from "./ComputerUseSettings.logic";

const target = {
  pid: 42,
  windowId: 7,
  bundleId: "com.apple.TextEdit",
  name: "TextEdit",
  title: "Notes",
};

function state(overrides: Partial<HostComputerUseState> = {}): HostComputerUseState {
  return {
    available: true,
    enabled: true,
    permissions: { accessibility: true, screenRecording: true },
    session: null,
    ...overrides,
  };
}

describe("computerUseUnavailableMessage", () => {
  it("explains a Mac without the native helper", () => {
    expect(computerUseUnavailableMessage(true, state({ available: false }))).toBe(
      "Computer use needs the desktop app on a Mac.",
    );
  });

  it("stays quiet once the desktop reports it is available", () => {
    expect(computerUseUnavailableMessage(true, state())).toBeUndefined();
    expect(computerUseUnavailableMessage(true, null)).toBeUndefined();
  });

  it("points web users at the desktop app", () => {
    expect(computerUseUnavailableMessage(false, null)).toBe(
      "Only available in the desktop app on a Mac.",
    );
  });
});

describe("missingComputerUsePermissions", () => {
  it("lists each permission macOS has not granted", () => {
    expect(
      missingComputerUsePermissions(
        state({ permissions: { accessibility: false, screenRecording: false } }),
      ),
    ).toEqual(["accessibility", "screenRecording"]);
    expect(
      missingComputerUsePermissions(
        state({ permissions: { accessibility: true, screenRecording: false } }),
      ),
    ).toEqual(["screenRecording"]);
    expect(missingComputerUsePermissions(state())).toEqual([]);
  });
});

describe("computerUseTargetLabel", () => {
  it("adds the window title only when it says something new", () => {
    expect(computerUseTargetLabel(target)).toBe("TextEdit · Notes");
    expect(computerUseTargetLabel({ ...target, title: "  " })).toBe("TextEdit");
    expect(computerUseTargetLabel({ ...target, title: "TextEdit" })).toBe("TextEdit");
  });
});

describe("liveComputerUseSession", () => {
  const expiresAt = "2026-11-29T12:00:00.000Z";
  const expiresMs = Date.parse(expiresAt);
  const session: HostComputerUseSession = { id: "s1", targets: [target], expiresAt };

  it("keeps a session until it expires", () => {
    expect(liveComputerUseSession(state({ session }), expiresMs - 1)).toBe(session);
    expect(liveComputerUseSession(state({ session }), expiresMs)).toBeNull();
  });

  it("keeps a thread's share, which has no time limit", () => {
    const shared: HostComputerUseSession = { id: "s1", targets: [target], threadId: "thread" };
    expect(liveComputerUseSession(state({ session: shared }), Number.MAX_SAFE_INTEGER)).toBe(
      shared,
    );
  });

  it("has no session without state", () => {
    expect(liveComputerUseSession(null, 0)).toBeNull();
  });
});
