import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { workerAttentionNowItem } from "./workerAttentionNow";

const environmentId = EnvironmentId.make("env");
const stalled = {
  worker: { environmentId, threadId: ThreadId.make("worker") },
  workerTitle: "Fix the login test",
  parent: { environmentId, threadId: ThreadId.make("parent") },
  runId: RunId.make("run-1"),
  since: "2026-11-29T08:00:00.000Z",
  reason: "stalled" as const,
};

const render = (canStop: boolean, stoppingRunId: string | null = null) => {
  const item = workerAttentionNowItem({
    workers: [stalled],
    canStop,
    stoppingRunId,
    onOpen: () => {},
    onStop: () => {},
  });
  return {
    item,
    actions: renderToStaticMarkup(<>{item?.actions}</>),
    description: renderToStaticMarkup(<>{item?.description}</>),
  };
};

describe("workerAttentionNowItem", () => {
  it("says what went wrong and links the worker", () => {
    const { item, description } = render(true);
    expect(item?.title).toBe("Worker stalled");
    expect(description).toContain("automatic restarts did not help");
    expect(description).toContain("Fix the login test");
  });

  it("offers Stop only to a connection that may operate threads, and never a restart", () => {
    expect(render(true).actions).toContain("Stop worker");
    expect(render(false).actions).not.toContain("Stop worker");
    expect(render(false).actions).toContain("Open worker");
    expect(render(true).actions).not.toMatch(/restart/i);
  });

  it("shows the stop in progress for the flagged run", () => {
    expect(render(true, "run-1").actions).toContain("Stopping…");
    expect(render(true, "run-other").actions).toContain("Stop worker");
  });

  it("on the worker itself, offers Stop and a message instead of a link to itself", () => {
    const item = workerAttentionNowItem({
      workers: [stalled],
      self: true,
      canStop: true,
      stoppingRunId: null,
      onOpen: () => {},
      onStop: () => {},
    });
    const actions = renderToStaticMarkup(<>{item?.actions}</>);
    const description = renderToStaticMarkup(<>{item?.description}</>);
    expect(actions).toContain("Stop worker");
    expect(actions).not.toContain("Open worker");
    expect(description).toContain("Send it a message to get it going");
    expect(description).not.toContain("Fix the login test");
  });

  it("has nothing to show without stuck workers", () => {
    expect(
      workerAttentionNowItem({
        workers: [],
        canStop: true,
        stoppingRunId: null,
        onOpen: () => {},
        onStop: () => {},
      }),
    ).toBeNull();
  });
});
