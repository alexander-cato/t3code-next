// oxlint-disable effecttsgo/node-builtin-import -- launcher integration with filesystem and fetch.
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import { expect, it, vi } from "vite-plus/test";
import { summarize, flushTelemetry } from "./telemetry.ts";

it("skips unauthenticated and upstream endpoints without consuming the delivery budget", async () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-queue-"));
  const endpoint = "https://cache.example/projects/t3code";
  try {
    const queue = NodePath.join(home, ".cache/t3-task-cache/telemetry");
    NodeFS.mkdirSync(queue, { recursive: true });
    const skipped = Array.from({ length: 101 }, (_, i) => `a${i}.json`);
    for (const file of skipped)
      NodeFS.writeFileSync(
        NodePath.join(queue, file),
        JSON.stringify({ endpoint: "https://old.example/projects/t3code", event: { id: file } }),
      );
    const upstream = "https://t3-task-cache.pinglabs.workers.dev/projects/t3code";
    skipped.push("a-upstream.json");
    NodeFS.writeFileSync(
      NodePath.join(queue, "a-upstream.json"),
      JSON.stringify({ endpoint: upstream, event: { id: "upstream" } }),
    );
    NodeFS.writeFileSync(
      NodePath.join(queue, "b.json"),
      JSON.stringify({ endpoint, event: { id: "current" } }),
    );
    NodeFS.mkdirSync(NodePath.join(home, ".config/t3-task-cache"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, ".config/t3-task-cache/credentials.json"),
      JSON.stringify({
        [endpoint]: { name: "alice", token: "secret-token" },
        [upstream]: { name: "alice", token: "legacy-token" },
      }),
    );
    using request = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    await flushTelemetry(home, {});
    expect(NodeFS.readdirSync(queue).sort()).toEqual(skipped.sort());
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0].toString()).toBe(`${endpoint}/telemetry`);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

const success = { infra_error: null, tracking_incomplete: false, upload_error: null };
const spawned = (cache_status: unknown, outcome: unknown = { Success: success }) => ({
  package_name: "@t3tools/monorepo",
  task_name: "test-cache:a",
  result: { Spawned: { cache_status, outcome } },
});

// Shapes captured from Vite+ 1.8 `last-summary.json` files.
it("reports why native tasks missed without paths, env values, or error text", () => {
  const tasks = summarize({
    tasks: [
      spawned({ Miss: "NotFound" }),
      spawned({
        Miss: {
          Changed: {
            changes: [{ File: { kind: "Added", path: "apps/server/src/new.txt" } }],
            changes_partial: true,
          },
        },
      }),
      spawned({
        Miss: {
          Changed: {
            changes: [{ File: { kind: "ContentModified", path: "apps/server/src/a.ts" } }],
            changes_partial: true,
          },
        },
      }),
      spawned({
        Miss: {
          Changed: {
            changes: [
              { Env: { mismatch: { Changed: { name: "SECRET" } }, source: "Fingerprinted" } },
            ],
          },
        },
      }),
      spawned({ Miss: { Changed: { changes: [{ Args: { from: ["a"], to: ["SECRET"] } }] } } }),
      spawned(
        {
          Miss: {
            RemoteReadFailed: {
              message: "remote cache fetch failed",
              causes: ["HTTP status 503", "Service unavailable (concurrency_limit)"],
            },
          },
        },
        {
          Success: {
            ...success,
            upload_error: { message: "HTTP status 403", causes: ["Write not permitted"] },
          },
        },
      ),
      spawned({ Miss: { RemoteReadFailed: { message: "error sending request", causes: [] } } }),
      spawned({ Miss: { SomethingNew: {} } }),
      spawned("Disabled"),
      { package_name: "p", task_name: "hit", result: { CacheHit: { saved_duration_ms: 5 } } },
    ],
  });
  expect(tasks.map(({ miss, upload }) => [miss, upload])).toEqual([
    ["cold", undefined],
    ["directory", undefined],
    ["content", undefined],
    ["config", undefined],
    ["config", undefined],
    ["remote_unavailable", "denied"],
    ["remote_failed", undefined],
    ["unknown", undefined],
    [undefined, undefined],
  ]);
  expect(JSON.stringify(tasks)).not.toMatch(/apps\/|SECRET|HTTP|concurrency_limit|Write/);
});
