import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  diffBaseRefRepositoryKey,
  resolveToolCallDiffTarget,
  selectThreadBranchBaseRef,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "./diffPanelStore";

describe("diffPanelStore", () => {
  beforeEach(() => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      baseRefByRepositoryKey: {},
    });
    useDiffPanelSessionStore.setState({ collapsedFileKeysByScopeKey: {} });
  });

  it("keeps a tool call selection independent of checkpoints and allows returning to Git changes", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "1",
    };
    const store = useDiffPanelStore.getState();
    store.selectToolCall(ref, target);
    store.reconcileTurnSelection(ref, []);
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "tool-call",
      ...target,
    });
    store.selectGitScope(ref, "branch");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: null,
    });
  });

  it("keeps Unicode whitespace at the edges of a picked base branch", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const store = useDiffPanelStore.getState();
    store.selectBranchBaseRef(ref, "feat\u00a0");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: "feat\u00a0",
    });
    store.selectBranchBaseRef(ref, " \t");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: null,
    });
  });

  it("shares a picked compare target with every thread of the repository", () => {
    const environmentId = EnvironmentId.make("env");
    const first = { environmentId, threadId: ThreadId.make("first") };
    const second = { environmentId, threadId: ThreadId.make("second") };
    const repositoryKey = diffBaseRefRepositoryKey(environmentId, {
      identityKey: "github.com/acme/app",
      rootPath: "/worktrees/first",
    });
    const otherRepositoryKey = diffBaseRefRepositoryKey(environmentId, {
      identityKey: "github.com/acme/other",
    });
    const store = useDiffPanelStore.getState();
    store.selectBranchBaseRef(second, "main", repositoryKey);
    store.selectBranchBaseRef(first, "v1.2.0", repositoryKey);

    const state = useDiffPanelStore.getState();
    expect(selectThreadBranchBaseRef(state, second, repositoryKey)).toBe("v1.2.0");
    // A thread of another repository keeps its own target.
    expect(selectThreadBranchBaseRef(state, second, otherRepositoryKey)).toBe("main");

    store.selectBranchBaseRef(first, null, repositoryKey);
    expect(selectThreadBranchBaseRef(useDiffPanelStore.getState(), second, repositoryKey)).toBe(
      null,
    );
  });

  it("names a repository by its identity across worktrees, or by its folder without one", () => {
    const environmentId = EnvironmentId.make("env");
    expect(diffBaseRefRepositoryKey(environmentId, { identityKey: "repo", rootPath: "/a" })).toBe(
      diffBaseRefRepositoryKey(environmentId, { identityKey: "repo", rootPath: "/b" }),
    );
    expect(diffBaseRefRepositoryKey(environmentId, { rootPath: "/a" })).not.toBe(
      diffBaseRefRepositoryKey(environmentId, { rootPath: "/b" }),
    );
    expect(diffBaseRefRepositoryKey(EnvironmentId.make("other"), { identityKey: "repo" })).not.toBe(
      diffBaseRefRepositoryKey(environmentId, { identityKey: "repo" }),
    );
    expect(diffBaseRefRepositoryKey(environmentId, {})).toBeNull();
    expect(diffBaseRefRepositoryKey(null, { identityKey: "repo" })).toBeNull();
  });

  it("refreshes a live tool-call target when its source item completes", () => {
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "live",
    };
    const now = DateTime.makeUnsafe("2026-10-28T00:00:00Z");
    const row = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: target.threadId,
      sourceItemId: target.itemId,
      item: {
        id: target.itemId,
        threadId: target.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "file_change" as const,
        fileName: "a.ts",
      },
    };
    expect(resolveToolCallDiffTarget(target, [row])).toBe(target);
    const completed = {
      ...row,
      item: { ...row.item, status: "completed" as const, completedAt: now },
    };
    expect(resolveToolCallDiffTarget(target, [completed])).toEqual({
      ...target,
      revision: DateTime.formatIso(now),
    });
    expect(
      resolveToolCallDiffTarget(target, [{ ...completed, sourceThreadId: ThreadId.make("other") }]),
    ).toBe(target);
    expect(resolveToolCallDiffTarget(target, [])).toBe(target);
  });

  it("retains fold choices when a panel consumer returns with fresh defaults", () => {
    const scopeKey = "environment-1:thread-1:branch";
    const defaults = new Set(["src/app.ts", "src/index.ts"]);
    useDiffPanelSessionStore.getState().updateCollapsedFileKeys(scopeKey, defaults, (current) => {
      const next = new Set(current);
      next.delete("src/app.ts");
      return next;
    });

    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(["src/index.ts"]),
    );

    useDiffPanelSessionStore.getState().updateCollapsedFileKeys(scopeKey, new Set(), (current) => {
      const next = new Set(current);
      next.delete("src/index.ts");
      return next;
    });
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );

    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(scopeKey, defaults, (current) => current);
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );
    expect(defaults).toEqual(new Set(["src/app.ts", "src/index.ts"]));
  });

  it("keeps the repository filter across turns and drops it for a requested file", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const selection = () => useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)];
    const store = useDiffPanelStore.getState();
    store.selectTurnRepository(ref, RunId.make("run-1"), "/work/api");
    store.selectTurn(ref, RunId.make("run-2"));
    expect(selection()).toMatchObject({ turnId: "run-2", repository: "/work/api" });
    store.selectTurn(ref, RunId.make("run-2"), "web/src/index.ts");
    expect(selection()).toEqual({
      kind: "turn",
      turnId: "run-2",
      filePath: "web/src/index.ts",
      revealRequestId: 2,
    });
    store.selectTurnRepository(ref, RunId.make("run-2"), "/work/api");
    store.selectTurnRepository(ref, RunId.make("run-2"), null);
    expect(selection()).not.toHaveProperty("repository");
  });
});
