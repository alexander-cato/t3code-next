import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SandboxSubmitInput } from "@t3tools/contracts/sandboxJobs";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as SandboxApiHttp from "./SandboxApiHttp.ts";
import * as SandboxConnections from "./SandboxConnections.ts";
import * as SandboxJobs from "./SandboxJobs.ts";
import * as SandboxPreviews from "./SandboxPreviews.ts";
import * as SandboxService from "./SandboxService.testkit.ts";
import * as SandboxSource from "./SandboxSource.ts";

const threadId = ThreadId.make("thread:sandbox");
const bytes = Buffer.from("hello\n");
const file = {
  path: "a.txt",
  mode: "100644" as const,
  size: bytes.length,
  sha256: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
  oid: "ce013625030ba8dba906f756967f9e9ca394464a",
};

const input: SandboxSubmitInput = { threadId, requestId: "check-1", command: "npm test" };

const setup = Effect.fnUntraced(function* (automaticMinutesPerDay = 60) {
  const service = yield* SandboxService.make;
  const sql = yield* SqlClient.SqlClient;
  const thread = liveThreadShell(threadId);
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${thread.projectId}, 'app', '/app', '[]', '2026-01-01', '2026-01-01')`;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make("seed:sandbox"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(thread).thread,
      },
    ],
  });

  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(stateDir, { recursive: true });
  yield* fileSystem.writeFileString(path.join(stateDir, "sandbox-token"), "project-token\n");
  yield* fileSystem.writeFileString(
    path.join(stateDir, "sandboxes.json"),
    JSON.stringify({
      url: "http://127.0.0.1:8443/v1",
      projects: {
        [thread.projectId]: {
          project: "app",
          tokenFile: "sandbox-token",
          automaticMinutesPerDay,
        },
      },
    }),
  );

  /** One run of the server: everything it holds in memory ends with `use`. */
  const server = <A, E, R>(use: Effect.Effect<A, E, R>) =>
    use.pipe(
      Effect.provide(
        SandboxJobs.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SandboxApiHttp.layer,
              SandboxPreviews.layer,
              ProjectStore.layer,
              T3ProjectFileLoader.layer,
              SandboxConnections.layer,
              Layer.succeed(
                SandboxSource.SandboxSource,
                SandboxSource.SandboxSource.of({
                  freeze: () =>
                    Effect.succeed({
                      topLevel: "/app",
                      baseCommit: "c".repeat(40),
                      pushedCommit: null,
                      edited: true,
                      files: [file],
                      fileCount: 1,
                      newFiles: ["a.txt"],
                      leftOut: [],
                      leftOutNew: [],
                    }),
                  read: () => Effect.succeed([{ sha256: file.sha256, bytes }]),
                }),
              ),
            ),
          ),
          Layer.fresh,
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, service.fetch),
    );
  return { service, server };
});

/** Runs time forward until CCloud hears `call`. */
const until = Effect.fnUntraced(function* (
  service: Effect.Success<typeof SandboxService.make>,
  call: string,
) {
  yield* Effect.raceFirst(
    Effect.repeat(service.nextCall, { until: (heard) => heard === call }),
    Effect.forever(TestClock.adjust("10 seconds")),
  );
});

const messages = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return (yield* threads.getThreadRecords(threadId, ["messages"])).messages.map(({ text }) => text);
});

const firstMessage = Effect.gen(function* () {
  yield* (yield* EventSink.EventSinkV2).stream({ afterSequence: 0 }).pipe(
    Stream.filter(({ event }) => event.type === "run.created" && event.threadId === threadId),
    Stream.runHead,
  );
  return yield* messages;
});

const provideServer = Effect.provide(
  Layer.merge(
    NodeServices.layer,
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "sandbox-jobs",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5",
          cwd: process.cwd(),
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ),
    }),
  ),
);

it.effect("a lost submit reply and two restarts still make one job and one message", () =>
  Effect.gen(function* () {
    const { service, server } = yield* setup();
    service.state.loseNextSubmitReply = true;
    const id = yield* server(
      Effect.gen(function* () {
        const jobs = yield* SandboxJobs.SandboxJobs;
        const saved = yield* jobs.submit(input);
        expect(saved.state).toBe("saving");
        yield* until(service, "submit reply lost");
        // The agent did not hear back either, and asks again.
        expect((yield* jobs.submit(input)).id).toBe(saved.id);
        return saved.id;
      }),
    );
    expect([...service.jobs.keys()]).toEqual([id]);

    const job = service.jobs.get(id)!;
    Object.assign(job, { state: "passed", exitCode: 0, cleanedUp: true });
    yield* server(
      Effect.gen(function* () {
        expect(yield* firstMessage).toEqual([expect.stringMatching(/passed \(exit 0\)/)]);
        yield* until(service, "acknowledged");
      }),
    );

    yield* server(
      Effect.gen(function* () {
        const jobs = yield* SandboxJobs.SandboxJobs;
        expect(yield* jobs.get(id)).toMatchObject({ state: "passed", cleanup: "confirmed" });
        expect(yield* messages).toHaveLength(1);
      }),
    );
    expect(service.jobs.size).toBe(1);
  }).pipe(provideServer),
);

it.effect.each([
  {
    name: "a pass on files CCloud did not confirm",
    end: { state: "passed", exitCode: 0, verified: false, cleanedUp: true },
    expired: false,
    state: "no-result",
  },
  { name: "a job CCloud no longer keeps", end: {}, expired: true, state: "unknown" },
])("$name is neither a pass nor a failure", ({ end, expired, state }) =>
  Effect.gen(function* () {
    const { service, server } = yield* setup();
    yield* server(
      Effect.gen(function* () {
        const jobs = yield* SandboxJobs.SandboxJobs;
        const { id } = yield* jobs.submit(input);
        yield* until(service, "submitted");
        Object.assign(service.jobs.get(id)!, end);
        if (expired) service.expired.add(id);
        yield* until(service, expired ? "asked after expiry" : "acknowledged");
        expect(yield* firstMessage).toEqual([expect.stringContaining("neither a pass nor")]);
        expect(yield* jobs.get(id)).toMatchObject({ state, exitCode: null });
      }),
    );
  }).pipe(provideServer),
);

it.effect("a job over the daily minutes is not sent without the user", () =>
  Effect.gen(function* () {
    const { service, server } = yield* setup(29);
    yield* server(
      Effect.gen(function* () {
        const jobs = yield* SandboxJobs.SandboxJobs;
        expect((yield* jobs.submit(input).pipe(Effect.flip)).reason).toBe("needs-approval");
        expect(yield* jobs.list(threadId)).toEqual({ jobs: [] });
        yield* jobs.submit(input, { approved: true });
        yield* until(service, "submitted");
      }),
    );
  }).pipe(provideServer),
);
