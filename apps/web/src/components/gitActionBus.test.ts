import { assert, describe, it, vi } from "vite-plus/test";

import { registerThreadCommitPushHandler, requestThreadCommitPush } from "./gitActionBus";

describe("gitActionBus", () => {
  it("runs the newest handler for the thread", () => {
    const older = vi.fn();
    const newer = vi.fn();
    const other = vi.fn();
    const disposers = [
      registerThreadCommitPushHandler("env:a", older),
      registerThreadCommitPushHandler("env:a", newer),
      registerThreadCommitPushHandler("env:b", other),
    ];

    assert.isTrue(requestThreadCommitPush("env:a"));
    assert.equal(newer.mock.calls.length, 1);
    assert.equal(older.mock.calls.length, 0);
    assert.equal(other.mock.calls.length, 0);

    disposers[1]?.();
    assert.isTrue(requestThreadCommitPush("env:a"));
    assert.equal(older.mock.calls.length, 1);
    for (const dispose of disposers) dispose();
  });

  it("hands a waiting request to the thread's next handler once", () => {
    assert.isFalse(requestThreadCommitPush("env:waiting"));
    const elsewhere = vi.fn();
    const disposeElsewhere = registerThreadCommitPushHandler("env:other", elsewhere);
    const handler = vi.fn();
    const dispose = registerThreadCommitPushHandler("env:waiting", handler);
    const later = vi.fn();
    const disposeLater = registerThreadCommitPushHandler("env:waiting", later);

    assert.equal(elsewhere.mock.calls.length, 0);
    assert.equal(handler.mock.calls.length, 1);
    assert.equal(later.mock.calls.length, 0);
    disposeElsewhere();
    dispose();
    disposeLater();
  });

  it("drops a waiting request no handler took in time", () => {
    vi.useFakeTimers();
    try {
      assert.isFalse(requestThreadCommitPush("env:stale"));
      vi.advanceTimersByTime(5_000);
      const handler = vi.fn();
      const dispose = registerThreadCommitPushHandler("env:stale", handler);
      assert.equal(handler.mock.calls.length, 0);
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
