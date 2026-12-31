// oxlint-disable-next-line effecttsgo/node-builtin-import -- a background job must outlive the call that starts it.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Scope from "effect/Scope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VirtualMachineService from "./VirtualMachineService.ts";
import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  VirtualMachineError,
  VirtualMachineSavedPolicy,
  VIRTUAL_MACHINE_RETENTION_DAYS,
} from "@t3tools/contracts/virtualMachine";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeVmError = Schema.encodeSync(VirtualMachineError);
const decodeVmError = Schema.decodeUnknownSync(VirtualMachineError);
const decodeLegacyPolicies = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(VirtualMachineSavedPolicy)),
);
const threadId = ThreadId.make("vm-test-thread");
const otherThread = ThreadId.make("other-thread");
const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const ticket = (viewerPath: string) =>
  output(
    json({ viewerPath, expiresAt: "2286-11-20T17:46:39Z", ticket: "t", filesRoot: "/Users/lume" }),
  );
// cua-spacesd is not answering yet.
const spacesdStarting = output("connection refused", 1);
const viewerCalls = (calls: ReadonlyArray<ProcessRunner.ProcessRunInput>) =>
  calls.filter((call) => call.args.includes("SystemService/CreateViewerTicket"));

const fixture = Effect.fn("vm.fixture")(function* (options?: {
  readonly enabled?: boolean;
  readonly machines?: ReadonlyArray<string>;
  readonly status?: string;
  readonly resume?:
    | ProcessRunner.ProcessRunOutput
    | Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>;
  readonly platform?: NodeJS.Platform;
  readonly gateway?: "bundled" | "non-executable";
  readonly environment?: NodeJS.ProcessEnv;
  readonly create?: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>;
  readonly power?: ProcessRunner.ProcessRunOutput;
  readonly fork?: (name: string) => Effect.Effect<void>;
  readonly powerChanged?: (name: string, action: "resume" | "suspend" | "rm") => void;
  readonly exec?:
    | Effect.Effect<ProcessRunner.ProcessRunOutput>
    | ((command: string) => ProcessRunner.ProcessRunOutput);
  readonly lumeStorage?: () => string;
  /** The device number the service sees for every file, which macOS can change on restart. */
  readonly device?: () => bigint;
  /** The creation time the service sees for every file. APFS clones share their source's. */
  readonly birthtime?: () => Date | undefined;
  readonly homeDirectory?: (root: string) => string;
  readonly foundationHome?: (root: string) => string;
  readonly lume?:
    | ProcessRunner.ProcessRunOutput
    | ((args: readonly string[]) => ProcessRunner.ProcessRunOutput);
  readonly list?: (
    count: number,
  ) => ProcessRunner.ProcessRunOutput | Effect.Effect<ProcessRunner.ProcessRunOutput> | undefined;
  /** What `cua sandbox info` returns for any VM. */
  readonly info?: () => ProcessRunner.ProcessRunOutput;
  readonly guestOrigin?: () => string;
  readonly view?: (count: number) => Effect.Effect<ProcessRunner.ProcessRunOutput>;
  // Contents of virtual-machines/adopted.json when the service starts.
  readonly adoptedRegistry?: string;
  readonly guestResponse?: (
    method: string,
    session: string | null,
    id: unknown,
    params?: Record<string, unknown>,
  ) => Response | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-test-" });
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const requests: {
    method: string;
    session: string | null;
    params?: Record<string, unknown>;
    url: string;
  }[] = [];
  let connectionCount = 0;
  const guestFetch: typeof fetch = async (_url, init) => {
    const url = String(_url);
    if (!["http://192.168.64.2:3211/mcp", "http://192.168.64.3:3211/mcp"].includes(url))
      return new Response(null, { status: 400 });
    const headers = new Headers(init?.headers);
    if (init?.method === "DELETE") {
      requests.push({ method: "DELETE", session: headers.get("mcp-session-id"), url });
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(String(init?.body));
    if (Object.keys(body).some((key) => !["jsonrpc", "id", "method", "params"].includes(key))) {
      return new Response(null, { status: 400 });
    }
    requests.push({
      url,
      method: body.method,
      session: headers.get("mcp-session-id"),
      params: body.params,
    });
    const response = options?.guestResponse?.(
      body.method,
      headers.get("mcp-session-id"),
      body.id,
      body.params,
    );
    if (response) return response;
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result =
      body.method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "guest", version: "1" },
          }
        : body.method === "tools/list"
          ? { tools: [{ name: "drag", inputSchema: { type: "object" } }] }
          : {
              content: [{ type: "text", text: "done" }],
              structuredContent: {
                element_token: `${headers.get("mcp-session-id")}:1`,
                reused:
                  body.params?.arguments?.element_token === `${headers.get("mcp-session-id")}:1`,
              },
            };
    return new Response(json({ jsonrpc: "2.0", id: body.id, result }), {
      headers: {
        "content-type": "application/json",
        ...(body.method === "initialize"
          ? { "mcp-session-id": `transport-${++connectionCount}` }
          : {}),
      },
    });
  };
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(bin);
  for (const name of ["lume", "cua"]) {
    const file = path.join(bin, name);
    yield* fs.writeFileString(file, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(file, 0o755);
  }
  const gateway = path.join(root, "Cua.app", "Contents", "MacOS", "cua-netgw");
  if (options?.gateway) {
    yield* fs.makeDirectory(path.dirname(gateway), { recursive: true });
    const executable = path.join(path.dirname(gateway), "cua");
    yield* fs.rename(path.join(bin, "cua"), executable);
    yield* fs.symlink(executable, path.join(bin, "cua"));
    yield* fs.writeFileString(gateway, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(gateway, options.gateway === "bundled" ? 0o755 : 0o600);
  }
  const settings = path.join(root, "userdata", "virtual-machines", "settings.json");
  yield* fs.makeDirectory(path.dirname(settings), { recursive: true });
  yield* fs.writeFileString(settings, json({ enabled: options?.enabled ?? true }));
  if (options?.adoptedRegistry !== undefined)
    yield* fs.writeFileString(
      path.join(path.dirname(settings), "adopted.json"),
      options.adoptedRegistry,
    );
  let status = options?.status ?? "stopped";
  let listCount = 0;
  let viewCount = 0;
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("fixture.run")(function* (input) {
      calls.push(input);
      if (input.command === "/usr/bin/osascript")
        return output(path.join(options?.foundationHome?.(root) ?? root, ".lume") + "\n");
      if (input.command === "lume" && input.args.join(" ") === "config storage list") {
        return output(
          options?.lumeStorage?.() ?? "VM Storage Locations:\n  - home: ~/.lume (default)\n",
        );
      }
      if (input.command === "lume")
        return typeof options?.lume === "function"
          ? options.lume(input.args)
          : (options?.lume ?? output("[]"));
      const args = input.args.slice(4);
      const origin =
        options?.guestOrigin?.() ??
        (args[2] === "local:second-vm" ? "http://192.168.64.3:3211" : "http://192.168.64.2:3211");
      switch (args[1]) {
        case "ls": {
          const response = options?.list?.(++listCount);
          return (
            (Effect.isEffect(response) ? yield* response : response) ??
            output(
              json([
                ...(options?.machines ?? ["native-tile"]).map((name) => ({
                  name,
                  status,
                  location: "local",
                  runtime: "lume",
                })),
                { name: "not-a-vm", status: "ready", location: "local", runtime: "qemu" },
                { name: "remote", status: "ready", location: "cloud", runtime: "lume" },
              ]),
            )
          );
        }
        case "mcp":
          if (args.at(-2) === "config")
            return output(
              json({
                type: "http",
                url: `${origin}/mcp`,
                headers: { "x-cua-env-authorization": "Bearer guest-root-secret" },
              }),
            );
          return output(
            json(
              args.at(-1) === "tools"
                ? { tools: [{ name: "drag" }] }
                : { content: [{ type: "text", text: "done" }] },
            ),
          );
        case "call":
          if (options?.view) return yield* options.view(++viewCount);
          return ticket("/viewer/#ticket=guest-view-ticket");
        case "info":
          return options?.info?.() ?? output("{}");
        case "resume":
          if (options?.resume)
            return Effect.isEffect(options.resume) ? yield* options.resume : options.resume;
          status = "ready";
          options?.powerChanged?.(args[2]!.slice(6), "resume");
          return output("{}");
        case "fork":
          if (options?.fork) yield* options.fork(args[3]!);
          return output("{}");
        case "rm":
          options?.powerChanged?.(args[2]!.slice(6), "rm");
          return options?.power ?? output("{}");
        case "suspend":
          if (options?.power) return options.power;
          status = "stopped";
          options?.powerChanged?.(args[2]!.slice(6), "suspend");
          return output("{}");
        case "exec":
          if (typeof options?.exec === "function") return options.exec(args.at(-1)!);
          if (options?.exec) return yield* options.exec;
          return output(json({ stdout: "guest output", stderr: "", returncode: 23 }), 23);
        case "cp":
          // A download leaves the guest file at the host path Cua was given.
          if (args[2]!.startsWith("local:"))
            yield* fs.writeFileString(args[3]!, "guest file").pipe(Effect.orDie);
          return output("{}");
        case "create":
          return options?.create ? yield* options.create : output("{}");
        default:
          return output("{}");
      }
    }),
  });
  const stat: FileSystem.FileSystem["stat"] = (file) =>
    fs.stat(file).pipe(
      Effect.map((info) => ({
        ...info,
        dev: options?.device?.() ?? info.dev,
        birthtime: Option.orElse(
          Option.fromUndefinedOr(options?.birthtime?.()),
          () => info.birthtime,
        ),
      })),
    );
  const layer = VirtualMachineService.layer.pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, { ...fs, stat })),
    Layer.provide(ServerConfig.layerTest(root, root)),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, guestFetch)),
    Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, runner)),
    Layer.provide(Layer.succeed(HostProcess.Platform, options?.platform ?? "darwin")),
    Layer.provide(Layer.succeed(HostProcess.Architecture, "arm64")),
    Layer.provide(
      Layer.effect(
        HostProcess.HomeDirectory,
        Effect.sync(() => options?.homeDirectory?.(root) ?? root),
      ),
    ),
    Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: bin, ...options?.environment })),
  );
  const start = Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Scope.Scope, "sequential");
    const services = yield* Layer.buildWithScope(layer, scope);
    return {
      vms: Context.get(services, VirtualMachineService.VirtualMachineService),
      close: Scope.close(scope, Exit.void),
    };
  });
  const service = yield* start;
  return {
    ...service,
    calls,
    root,
    fs,
    stat,
    path,
    requests,
    gateway,
    restart: service.close.pipe(Effect.andThen(start)),
  };
});

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** The real thread and project services over a database where `threadId` works in `workspace`. */
const layerWorkspaceThread = (workspace: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { thread } = McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(threadId),
        worktreePath: workspace,
      });
      yield* projections.apply({
        id: EventId.make(`thread:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: thread.createdAt,
        payload: thread,
      });
    }),
  ).pipe(
    Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "vm-workspace-thread" })),
  );

it.effect("requires explicit enablement and leaves unsupported hosts idle", () =>
  provide(
    Effect.gen(function* () {
      const disabled = yield* fixture({ enabled: false });
      expect(
        (yield* disabled.vms.open({ name: "native-tile", threadId }).pipe(Effect.flip)).reason,
      ).toBe("disabled");
      expect((yield* disabled.vms.list).machines).toEqual([]);
      expect(disabled.calls).toEqual([]);
      const linux = yield* fixture({ platform: "linux" });
      expect((yield* linux.vms.list).available).toBe(false);
      expect(linux.calls).toEqual([]);
    }),
  ),
);

it.effect.each([
  { gateway: "bundled", environment: {}, expected: true },
  { gateway: "bundled", environment: { CUA_NETGW: "/custom/cua-netgw" }, expected: false },
  { gateway: "non-executable", environment: {}, expected: false },
  { environment: {}, expected: false },
] as const)(
  "resolves only an executable bundled gateway while preserving explicit CUA_NETGW: %j",
  (input) =>
    provide(
      Effect.gen(function* () {
        const { vms, calls, fs, gateway } = yield* fixture(input);
        yield* vms.list;
        const cua = calls.find((call) => call.command === "cua");
        if (input.expected) {
          expect(cua?.env?.CUA_NETGW).toBe(yield* fs.realPath(gateway));
          expect(cua?.env?.PATH).toBeDefined();
        } else {
          expect(cua?.env).toBeUndefined();
        }
      }),
    ),
);

it.effect("lists only local Lume VMs and isolates Cua from the user's global state", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, root, path } = yield* fixture();
      expect((yield* vms.list).machines).toEqual([{ name: "native-tile", status: "stopped" }]);
      expect(calls.find((call) => call.command === "cua")?.args).toEqual([
        "--embedded",
        "--state-dir",
        path.join(root, "userdata", "virtual-machines", "cua"),
        "--json",
        "sandbox",
        "ls",
        "--local",
        "--no-size",
      ]);
    }),
  ),
);

it.effect(
  "opens a guest without launching a host viewer and keeps credentials out of shared state",
  () =>
    provide(
      Effect.gen(function* () {
        const { vms, calls } = yield* fixture();
        const viewer = yield* vms.open({ name: "native-tile", threadId });
        expect(viewer.viewerPath).toMatch(
          /^\/api\/vm-viewer\/[^/]+\/viewer\/#ticket=guest-view-ticket&clipboard=view$/,
        );
        expect(calls.some((call) => call.args.includes("resume"))).toBe(true);
        const [minted] = viewerCalls(calls);
        expect(minted?.args).toContain("http://192.168.64.2:3211/");
        expect(minted?.env?.CUA_ENV_TOKEN).toBe("guest-root-secret");
        expect(json(minted?.args)).not.toContain("secret");
        expect(calls.some((call) => call.args.includes("view"))).toBe(false);
        expect(yield* vms.state).toMatchObject({ sessions: [{ name: "native-tile", threadId }] });
        expect(json(yield* vms.state)).not.toContain("secret");
        expect(json(yield* vms.state)).not.toContain("ticket");
        const lease = viewer.viewerPath.split("/")[3]!;
        expect(yield* vms.viewerUpstream(lease)).toBe("http://192.168.64.2:3211/");
        yield* TestClock.adjust("1 hour");
        expect(yield* vms.viewerUpstream(lease)).toBeNull();
      }),
    ),
);

it.effect("restarts a guest desktop service once for every viewer that gets no video", () =>
  provide(
    Effect.gen(function* () {
      let returncode = 1;
      const { vms, calls } = yield* fixture({
        exec: () => output(json({ stdout: "", stderr: "", returncode }), returncode),
      });
      const restarts = () => calls.filter((call) => call.args.includes("exec")).length;
      const first = yield* vms.open({ name: "native-tile", threadId });
      const second = yield* vms.open({ name: "native-tile", threadId: ThreadId.make("vm-other") });
      yield* vms.restartDesktop("unknown-lease");
      expect(restarts()).toBe(0);
      // A restart that did not start leaves the next viewer free to try again.
      yield* vms.restartDesktop(first.viewerPath.split("/")[3]!);
      returncode = 0;
      yield* vms.restartDesktop(first.viewerPath.split("/")[3]!);
      yield* vms.restartDesktop(second.viewerPath.split("/")[3]!);
      expect(restarts()).toBe(2);
      expect(calls.findLast((call) => call.args.includes("exec"))?.args.at(-1)).toBe(
        '(sleep 1; launchctl kickstart -k "gui/$(id -u)/com.trycua.spacesd") >/dev/null 2>&1 &',
      );
      yield* TestClock.adjust("2 minutes");
      const third = yield* vms.open({ name: "native-tile", threadId });
      yield* vms.restartDesktop(third.viewerPath.split("/")[3]!);
      expect(restarts()).toBe(3);
    }),
  ),
);

it.effect.each(["ready", "running"])(
  "resumes a guest despite stale %s inventory before requesting its desktop",
  (status) =>
    provide(
      Effect.gen(function* () {
        const { vms, calls } = yield* fixture({
          status,
          view: (): Effect.Effect<ProcessRunner.ProcessRunOutput> =>
            Effect.succeed(
              calls.some((call) => call.args.includes("resume"))
                ? ticket("/viewer/#ticket=guest-view-ticket")
                : spacesdStarting,
            ),
        });
        yield* vms.open({ name: "native-tile", threadId });
        expect((yield* vms.state).sessions).toEqual([{ name: "native-tile", threadId }]);
      }),
    ),
);

it.effect.each(["ready", "running"])(
  "opens a %s guest whose desktop is up without resuming it",
  (status) =>
    provide(
      Effect.gen(function* () {
        const { vms, calls } = yield* fixture({ status });
        yield* vms.open({ name: "native-tile", threadId });
        expect(calls.some((call) => call.args.includes("resume"))).toBe(false);
        expect((yield* vms.state).sessions).toEqual([{ name: "native-tile", threadId }]);
      }),
    ),
);

it.effect("reads a running guest's address once, and again after a failed mint or a restart", () =>
  provide(
    Effect.gen(function* () {
      let failNext = false;
      const { vms, calls } = yield* fixture({
        status: "ready",
        view: () => {
          const failed = failNext;
          failNext = false;
          return Effect.succeed(failed ? spacesdStarting : ticket("/viewer/#ticket=t"));
        },
      });
      const reads = () => calls.filter((call) => call.args.includes("config")).length;
      yield* vms.open({ name: "native-tile", threadId });
      yield* vms.open({ name: "native-tile", threadId });
      expect(reads()).toBe(1);
      failNext = true;
      yield* vms.open({ name: "native-tile", threadId });
      expect(reads()).toBe(2);
      yield* vms.stop("native-tile");
      yield* vms.open({ name: "native-tile", threadId });
      expect(reads()).toBe(3);
    }),
  ),
);

it.effect.each([
  ["unknown", "Start failed", "command-exit", "Cua reported a command failure"],
  ["gateway", "cua-netgw is not available", "network-gateway", "could not locate its cua-netgw"],
  ["disk", "No space left on device", "disk-space", "insufficient disk space"],
  [
    "limit",
    "The maximum number of supported virtual machines has been reached",
    "vm-limit",
    "running VM limit",
  ],
  // Virtualization's own wording for the limit.
  [
    "Apple limit",
    "The number of virtual machines exceeds the limit. The maximum supported number of active virtual machines has been reached.",
    "vm-limit",
    "running VM limit",
  ],
  [
    "Cua limit",
    "this Mac already runs 2 macOS VMs (work, nt-ci-3); Apple allows 2 at once",
    "vm-limit",
    "running VM limit",
  ],
  [
    "download",
    "failed to pull macOS image: registry connection failed",
    "image-download",
    "image could not be downloaded",
  ],
  [
    "service",
    "Lume daemon connection refused",
    "local-service",
    "could not reach its local VM service",
  ],
  ["permission", "Operation not permitted", "permission", "host denied access"],
])(
  "keeps a failed resume private and identifies its %s failure",
  ([_label, stderr, failure, explanation]) =>
    provide(
      Effect.gen(function* () {
        const privateOutput =
          "/Users/example/private Bearer guest-secret https://guest.test/?ticket=private-ticket";
        const { vms, calls } = yield* fixture({
          resume: { ...output(privateOutput, 17), stderr: `${stderr}\n${privateOutput}` },
        });
        const error = yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.flip);
        expect(error.operation).toBe("start");
        expect(error.failure).toBe(failure);
        expect(error.message).toContain(explanation);
        expect(error.message).toContain("cua sandbox resume (exit 17)");
        expect(error.diagnosticId).toMatch(/^vm-[a-f0-9]{12}$/);
        const encoded = encodeVmError(error);
        const decoded = decodeVmError(encoded);
        expect(decoded.message).toBe(error.message);
        expect(decoded.command).toBe("cua sandbox resume");
        expect(decoded.exitCode).toBe(17);
        expect(decoded.diagnosticId).toBe(error.diagnosticId);
        for (const privateText of [
          "/Users/example",
          "guest-secret",
          "guest.test",
          "private-ticket",
        ])
          expect(json(encoded)).not.toContain(privateText);
        expect(viewerCalls(calls)).toHaveLength(0);
        expect((yield* vms.state).sessions).toEqual([]);
      }),
    ),
);

it.effect.each([
  [
    "timeout",
    new ProcessRunner.ProcessTimeoutError({ command: "cua", argumentCount: 3, timeoutMs: 300_000 }),
  ],
  [
    "spawn",
    new ProcessRunner.ProcessSpawnError({
      command: "cua",
      argumentCount: 3,
      cause: new Error("private-spawn-details"),
    }),
  ],
  [
    "output-limit",
    new ProcessRunner.ProcessOutputLimitError({
      command: "cua",
      argumentCount: 3,
      stream: "stderr",
      maxBytes: 8_000_000,
      observedBytes: 8_000_001,
    }),
  ],
] as const)("distinguishes a %s failure before Cua returns an exit status", ([failure, cause]) =>
  provide(
    Effect.gen(function* () {
      const { vms } = yield* fixture({ resume: Effect.fail(cause) });
      const error = yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.flip);
      expect(error.failure).toBe(failure);
      expect(error.command).toBe("cua sandbox resume");
      expect(error.exitCode).toBeUndefined();
      expect(json(encodeVmError(error))).not.toContain("private-spawn-details");
    }),
  ),
);

it.effect("waits for the desktop while cua-spacesd starts after resume", () =>
  provide(
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const { vms, calls } = yield* fixture({
        view: (count) =>
          count === 1
            ? Deferred.succeed(starting, undefined).pipe(Effect.as(spacesdStarting))
            : Effect.succeed(ticket("/viewer/#ticket=ready")),
      });
      const opening = yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.forkChild);
      yield* Deferred.await(starting);
      expect((yield* vms.state).sessions).toEqual([]);
      yield* TestClock.adjust("2 seconds");
      const viewer = yield* Fiber.join(opening);
      expect(viewer.viewerPath).toMatch(/\/viewer\/#ticket=ready&clipboard=view$/);
      expect(viewerCalls(calls)).toHaveLength(2);
    }),
  ),
);

it.effect("bounds desktop startup waiting and leaves no viewer session on timeout", () =>
  provide(
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const { vms, calls } = yield* fixture({
        view: () => Deferred.succeed(starting, undefined).pipe(Effect.as(spacesdStarting)),
      });
      const opening = yield* vms
        .open({ name: "native-tile", threadId })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(starting);
      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(opening);
      expect(error.reason).toBe("command-failed");
      expect(error.message).toContain("did not issue a viewer ticket");
      expect(error.message).toContain("reconnect");
      expect(error.message).not.toContain("Update Cua");
      expect((yield* vms.state).sessions).toEqual([]);
      expect(viewerCalls(calls).length).toBeLessThanOrEqual(61);
    }),
  ),
);

it.effect("rejects malformed viewer responses without retrying", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls } = yield* fixture({
        view: () => Effect.succeed(output(json({ via: "vnc", url: "vnc://192.168.64.2" }))),
      });
      expect((yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.flip)).reason).toBe(
        "invalid-response",
      );
      expect(viewerCalls(calls)).toHaveLength(1);
    }),
  ),
);

it.effect(
  "attributes only current gateway failures and reconnects with a fresh guest address",
  () =>
    provide(
      Effect.gen(function* () {
        let reachable = false;
        let started = yield* Deferred.make<void>();
        const { vms, root, fs, path, calls } = yield* fixture({
          guestOrigin: () => (reachable ? "http://127.0.0.1:45552" : "http://127.0.0.1:45551"),
          view: () =>
            reachable
              ? Effect.succeed(ticket("/viewer/#ticket=recovered"))
              : Deferred.succeed(started, undefined).pipe(
                  Effect.as(output("EOF private-detail", 1)),
                ),
        });
        const directory = path.join(root, ".cua", "vmm", "lume", "native-tile");
        yield* fs.makeDirectory(directory, { recursive: true });
        const log = path.join(directory, "netgw.log");
        const line =
          'tcpproxy: error dialing "10.0.3.15:3211": connect tcp 10.0.3.15:3211: no route to host\n';
        yield* fs.writeFileString(log, line);
        const open = vms.open({ name: "native-tile", threadId });
        const failed = yield* open.pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* fs.writeFileString(log, line, { flag: "a" });
        yield* TestClock.adjust("2 minutes");
        const error = yield* Fiber.join(failed);
        expect(error.failure).toBe("guest-route");
        expect(error.message).toContain("no route");
        expect(json(error)).not.toMatch(/private-detail|10\.0\.3|guest-root-secret/);
        expect((yield* vms.state).sessions).toEqual([]);
        yield* vms.stop("native-tile");
        started = yield* Deferred.make<void>();
        const stale = yield* open.pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* fs.writeFileString(log, line.replaceAll("3211", "22"), { flag: "a" });
        yield* TestClock.adjust("2 minutes");
        expect((yield* Fiber.join(stale)).failure).toBe("timeout");
        expect(viewerCalls(calls).at(-1)?.args).toContain("http://127.0.0.1:45551/");
        reachable = true;
        expect((yield* open).viewerPath).toContain("ticket=recovered");
        expect(viewerCalls(calls).at(-1)?.args).toContain("http://127.0.0.1:45552/");
        expect((yield* vms.state).sessions).toEqual([{ name: "native-tile", threadId }]);
      }),
    ),
);

it.effect("still rejects HTTP viewers without a ticket", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls } = yield* fixture({
        view: () => Effect.succeed(ticket("/viewer/#files=%2FUsers%2Flume")),
      });
      expect((yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.flip)).reason).toBe(
        "invalid-response",
      );
      expect(viewerCalls(calls)).toHaveLength(1);
    }),
  ),
);

it.effect("pins guest commands to an open thread and preserves command exit codes", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, requests } = yield* fixture();
      expect(
        (yield* vms.exec(threadId, { name: "native-tile", command: "id" }).pipe(Effect.flip))
          .reason,
      ).toBe("not-open");
      yield* vms.open({ name: "native-tile", threadId });
      expect(
        (yield* vms.exec(otherThread, { name: "native-tile", command: "id" }).pipe(Effect.flip))
          .reason,
      ).toBe("not-open");
      const command = "printf '%s' '$(touch /tmp/host-should-not-run); `whoami`'";
      expect(yield* vms.exec(threadId, { name: "native-tile", command })).toEqual({
        stdout: "guest output",
        stderr: "",
        exitCode: 23,
      });
      expect(calls.at(-1)?.args.slice(4)).toEqual([
        "sandbox",
        "exec",
        "local:native-tile",
        "--timeout",
        "300",
        "--",
        command,
      ]);
      // Cua stops the command at the limit; the host process waits a little longer for its reply.
      yield* vms.exec(threadId, {
        name: "native-tile",
        command: "./script/ci.sh",
        cwd: "/Users/lume/app",
        timeoutSeconds: 1800,
      });
      expect(calls.at(-1)?.args.slice(7)).toEqual([
        "--timeout",
        "1800",
        "--cwd",
        "/Users/lume/app",
        "--",
        "./script/ci.sh",
      ]);
      expect(calls.at(-1)?.timeout).toBe("1830 seconds");
      yield* vms.control(threadId, { name: "native-tile", tool: "drag", arguments: { x: 10 } });
      // Control reuses the guest address the open read.
      const configReads = calls.filter((call) => call.args.includes("config"));
      expect(configReads.map((call) => call.args.slice(4))).toEqual([
        ["sandbox", "mcp", "local:native-tile", "env", "config", "--show-secrets"],
      ]);
      expect(requests.at(-1)).toMatchObject({
        method: "tools/call",
        session: "transport-1",
        params: { name: "drag", arguments: { x: 10 } },
      });
      expect(json(yield* vms.state)).not.toContain("guest-root-secret");
      expect(configReads[0]?.env).toBeUndefined();
    }),
  ),
);

it.effect("revokes views on close, suspend and disable while preserving VM files", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, requests } = yield* fixture();
      const first = yield* vms.open({ name: "native-tile", threadId });
      yield* vms.tools(threadId, "native-tile");
      yield* vms.close({ name: "native-tile", threadId });
      expect((yield* vms.state).closedSessions).toEqual([
        { name: "native-tile", threadId, id: expect.any(String) },
      ]);
      expect(yield* vms.viewerUpstream(first.viewerPath.split("/")[3]!)).toBeNull();
      expect(calls.some((call) => call.args.includes("suspend"))).toBe(false);
      yield* vms.open({ name: "native-tile", threadId });
      expect((yield* vms.state).closedSessions).toEqual([]);
      yield* vms.tools(threadId, "native-tile");
      yield* vms.stop("native-tile");
      expect((yield* vms.state).sessions).toEqual([]);
      const last = yield* vms.open({ name: "native-tile", threadId });
      yield* vms.tools(threadId, "native-tile");
      yield* vms.configure(false);
      expect(
        requests.filter((request) => request.method === "DELETE").map((request) => request.session),
      ).toEqual(["transport-1", "transport-2", "transport-3"]);
      expect(yield* vms.viewerUpstream(last.viewerPath.split("/")[3]!)).toBeNull();
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
    }),
  ),
);

it.effect("creates in the background and reports completion without polling", () =>
  provide(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<ProcessRunner.ProcessRunOutput>();
      const { vms, calls } = yield* fixture({
        create: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      });
      yield* vms.create({ name: "new-vm", cpu: 4, memoryGb: 8 });
      yield* Deferred.await(started);
      expect((yield* vms.state).operations).toEqual([
        { name: "new-vm", status: "creating", error: null },
      ]);
      expect(calls.find((call) => call.args.includes("create"))?.args).toEqual(
        expect.arrayContaining(["--on", "local", "--runtime", "lume", "--wait", "desktop"]),
      );
      // Lume's pull API accepts name:tag; digest references fail before downloading.
      expect(calls.find((call) => call.args.includes("create"))?.args[6]).toMatch(
        /^ghcr\.io\/trycua\/macos:26-\d{8}-[a-f0-9]{7}$/,
      );
      expect((yield* vms.configure(false).pipe(Effect.flip)).reason).toBe("busy");
      expect((yield* vms.dismiss("new-vm").pipe(Effect.flip)).reason).toBe("busy");
      const subscription = yield* vms.subscribe;
      yield* Deferred.succeed(finish, output("{}"));
      const completed = yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((state) => state.operations.length === 0),
        Stream.runHead,
      );
      expect(Option.isSome(completed)).toBe(true);
    }),
  ),
);

it.effect("keeps a provisioned guest available to open when the post-create refresh fails", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls } = yield* fixture({
        list: (count) =>
          count === 2
            ? output("", 1)
            : count > 2
              ? output(
                  json([{ name: "new-vm", status: "stopped", location: "local", runtime: "lume" }]),
                )
              : undefined,
      });
      const subscription = yield* vms.subscribe;
      yield* vms.create({ name: "new-vm", cpu: 4, memoryGb: 8 });
      const completed = yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter(
          (state) =>
            state.operations.some((operation) => operation.status === "failed") ||
            (state.operations.length === 0 &&
              state.machines.some((machine) => machine.name === "new-vm")),
        ),
        Stream.runHead,
      );
      expect(Option.getOrThrow(completed)).toMatchObject({
        machines: expect.arrayContaining([{ name: "new-vm", status: "ready" }]),
        operations: [],
      });
      const viewer = yield* vms.open({ name: "new-vm", threadId });
      expect(viewer.name).toBe("new-vm");
      expect(calls.some((call) => call.args.includes("resume"))).toBe(true);
      expect(calls.filter((call) => call.args.includes("create"))).toHaveLength(1);
    }),
  ),
);

it.effect("retries a real creation failure and still rejects an unrelated existing guest", () =>
  provide(
    Effect.gen(function* () {
      let attempts = 0;
      const { vms, calls } = yield* fixture({
        create: Effect.sync(() => output("{}", ++attempts === 1 ? 1 : 0)),
      });
      expect(
        (yield* vms.create({ name: "native-tile", cpu: 4, memoryGb: 8 }).pipe(Effect.flip)).reason,
      ).toBe("already-exists");
      expect(calls.some((call) => call.args.includes("create"))).toBe(false);
      const subscription = yield* vms.subscribe;
      yield* vms.create({ name: "new-vm", cpu: 4, memoryGb: 8 });
      yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((state) =>
          state.operations.some((operation) => operation.status === "failed"),
        ),
        Stream.runHead,
      );
      yield* vms.create({ name: "new-vm", cpu: 4, memoryGb: 8 });
      yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((state) => state.operations.length === 0),
        Stream.runHead,
      );
      expect(attempts).toBe(2);
    }),
  ),
);

it.effect("uploads workspace artifacts and rejects paths or symlinks outside the workspace", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, root, fs, path } = yield* fixture();
      yield* vms.open({ name: "native-tile", threadId });
      const workspace = path.join(root, "workspace");
      yield* fs.makeDirectory(workspace);
      yield* fs.writeFileString(path.join(workspace, "build.tar"), "test build");
      const outside = path.join(root, "private.txt");
      yield* fs.writeFileString(outside, "outside");
      yield* fs.symlink(outside, path.join(workspace, "link.txt"));
      const context = yield* Layer.build(layerWorkspaceThread(workspace));
      for (const relativePath of ["../private.txt", outside, "link.txt"]) {
        const error = yield* vms
          .upload(threadId, { name: "native-tile", relativePath, guestPath: "/tmp/artifact" })
          .pipe(Effect.provide(context), Effect.flip);
        expect(error.reason).toBe("not-found");
        expect(error.message).toContain("inside this thread's workspace");
      }
      expect(calls.some((call) => call.args.includes("cp"))).toBe(false);
      yield* vms
        .upload(threadId, {
          name: "native-tile",
          relativePath: "build.tar",
          guestPath: "/tmp/build.tar",
        })
        .pipe(Effect.provide(context));
      expect(calls.at(-1)?.args.slice(4)).toEqual([
        "sandbox",
        "cp",
        yield* fs.realPath(path.join(workspace, "build.tar")),
        "local:native-tile:/tmp/build.tar",
      ]);
    }),
  ),
);

it.effect("records a failed background creation so it can be retried", () =>
  provide(
    Effect.gen(function* () {
      const finish = yield* Deferred.make<ProcessRunner.ProcessRunOutput>();
      const started = yield* Deferred.make<void>();
      const { vms, calls } = yield* fixture({
        create: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      });
      yield* vms.create({ name: "new-vm", cpu: 4, memoryGb: 8 });
      yield* Deferred.await(started);
      const subscription = yield* vms.subscribe;
      yield* Deferred.succeed(finish, {
        ...output("", 1),
        stderr:
          "\u001b[33mWARN\u001b[0m lume serve is older than cua needs\n" +
          "cua: local runtime: [local] cua-netgw is not available: set CUA_NETGW to its path\n" +
          "Private context: /Users/example/private Bearer guest-secret http://localhost:3211/?ticket=private-ticket",
      });
      const failed = yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((state) =>
          state.operations.some((operation) => operation.status === "failed"),
        ),
        Stream.runHead,
      );
      expect(Option.getOrThrow(failed).operations[0]).toMatchObject({
        name: "new-vm",
        status: "failed",
      });
      const message = Option.getOrThrow(failed).operations[0]?.error;
      expect(message).toContain("cua sandbox create");
      expect(message).toContain("exit 1");
      expect(message).toContain("cua-netgw");
      expect(message).toContain("CUA_NETGW");
      expect(message).toContain("Diagnostic ID:");
      for (const privateText of ["/Users/example", "guest-secret", "localhost", "private-ticket"])
        expect(message).not.toContain(privateText);
      const callsBeforeDismiss = calls.length;
      yield* vms.dismiss("new-vm");
      expect((yield* vms.state).operations).toEqual([]);
      expect(calls).toHaveLength(callsBeforeDismiss);
    }),
  ),
);

it.effect("preserves AX tokens on one transport per thread and revokes it on close", () =>
  provide(
    Effect.gen(function* () {
      const { vms, requests } = yield* fixture();
      yield* vms.open({ name: "native-tile", threadId });
      const snapshot = yield* vms.control(threadId, {
        name: "native-tile",
        tool: "get_window_state",
        arguments: { session: "calculator" },
      });
      expect(snapshot).toMatchObject({ structuredContent: { element_token: "transport-1:1" } });
      yield* vms.tools(threadId, "native-tile");
      yield* vms.open({ name: "native-tile", threadId });
      const click = yield* vms.control(threadId, {
        name: "native-tile",
        tool: "click",
        arguments: { session: "calculator", element_token: "transport-1:1" },
      });
      expect(click).toMatchObject({ structuredContent: { reused: true } });
      expect(requests.filter((request) => request.method === "initialize")).toHaveLength(1);
      yield* vms.open({ name: "native-tile", threadId: otherThread });
      yield* vms.tools(otherThread, "native-tile");
      expect(requests.at(-1)?.session).toBe("transport-2");
      yield* vms.close({ name: "native-tile", threadId });
      expect(requests.at(-1)).toMatchObject({ method: "DELETE", session: "transport-1" });
      yield* vms.open({ name: "native-tile", threadId });
      yield* vms.tools(threadId, "native-tile");
      expect(requests.at(-1)?.session).toBe("transport-3");
    }),
  ),
);

it.effect("keeps two VMs open in one thread with isolated persistent guest tokens", () =>
  provide(
    Effect.gen(function* () {
      const { vms, requests } = yield* fixture({ machines: ["native-tile", "second-vm"] });
      const first = yield* vms.open({ name: "native-tile", threadId });
      yield* vms.tools(threadId, "native-tile");
      const firstSnapshot = yield* vms.control(threadId, {
        name: "native-tile",
        tool: "get_window_state",
        arguments: {},
      });
      expect(firstSnapshot).toMatchObject({
        structuredContent: { element_token: "transport-1:1" },
      });
      const second = yield* vms.open({ name: "second-vm", threadId });
      yield* vms.tools(threadId, "second-vm");
      const secondSnapshot = yield* vms.control(threadId, {
        name: "second-vm",
        tool: "get_window_state",
        arguments: {},
      });
      expect(secondSnapshot).toMatchObject({
        structuredContent: { element_token: "transport-2:1" },
      });
      for (const [name, token, url] of [
        ["native-tile", "transport-1:1", "http://192.168.64.2:3211/mcp"],
        ["second-vm", "transport-2:1", "http://192.168.64.3:3211/mcp"],
      ] as const) {
        yield* vms.tools(threadId, name);
        expect(
          yield* vms.control(threadId, {
            name,
            tool: "click",
            arguments: { element_token: token },
          }),
        ).toMatchObject({ structuredContent: { reused: true } });
        expect(requests.at(-1)).toMatchObject({ url, session: token.split(":")[0] });
        expect(
          yield* vms.control(threadId, {
            name,
            tool: "click",
            arguments: {
              element_token: token === "transport-1:1" ? "transport-2:1" : "transport-1:1",
            },
          }),
        ).toMatchObject({ structuredContent: { reused: false } });
      }
      yield* vms.open({ name: "native-tile", threadId });
      expect((yield* vms.state).sessions).toHaveLength(2);
      expect(yield* vms.viewerUpstream(first.viewerPath.split("/")[3]!)).toBe(
        "http://192.168.64.2:3211/",
      );
      expect(yield* vms.viewerUpstream(second.viewerPath.split("/")[3]!)).toBe(
        "http://192.168.64.3:3211/",
      );
      expect(requests.filter((request) => request.method === "initialize")).toHaveLength(2);
      expect(requests.filter((request) => request.method === "DELETE")).toEqual([]);
    }),
  ),
);

it.effect("closing one VM preserves the thread's other VM and the same VM in another thread", () =>
  provide(
    Effect.gen(function* () {
      const { vms, requests } = yield* fixture({ machines: ["native-tile", "second-vm"] });
      const first = yield* vms.open({ name: "native-tile", threadId });
      yield* vms.tools(threadId, "native-tile");
      const second = yield* vms.open({ name: "second-vm", threadId });
      yield* vms.tools(threadId, "second-vm");
      const other = yield* vms.open({ name: "native-tile", threadId: otherThread });
      expect(
        (yield* vms.remove("native-tile", { forThread: threadId }).pipe(Effect.flip)).reason,
      ).toBe("protected");
      yield* vms.tools(otherThread, "native-tile");
      expect(requests.filter((request) => request.method === "DELETE")).toEqual([]);
      yield* vms.close({ name: "native-tile", threadId });
      expect((yield* vms.state).sessions).toEqual([
        { name: "second-vm", threadId },
        { name: "native-tile", threadId: otherThread },
      ]);
      expect(yield* vms.viewerUpstream(first.viewerPath.split("/")[3]!)).toBeNull();
      expect(yield* vms.viewerUpstream(second.viewerPath.split("/")[3]!)).not.toBeNull();
      expect(yield* vms.viewerUpstream(other.viewerPath.split("/")[3]!)).not.toBeNull();
      expect((yield* vms.tools(threadId, "native-tile").pipe(Effect.flip)).reason).toBe("not-open");
      for (const [id, name, token] of [
        [threadId, "second-vm", "transport-2:1"],
        [otherThread, "native-tile", "transport-3:1"],
      ] as const) {
        yield* vms.tools(id, name);
        expect(
          yield* vms.control(id, { name, tool: "click", arguments: { element_token: token } }),
        ).toMatchObject({ structuredContent: { reused: true } });
      }
      expect(requests.filter((request) => request.method === "DELETE")).toMatchObject([
        { session: "transport-1" },
      ]);
      expect(requests.filter((request) => request.method === "initialize")).toHaveLength(3);
    }),
  ),
);

it.effect("a lease can release its VM session but cannot take over a tab reopened by a user", () =>
  provide(
    Effect.gen(function* () {
      const { vms } = yield* fixture();
      const target = { name: "native-tile", threadId };
      yield* vms.open(target, "lease");
      yield* vms.open({ ...target, renew: true });
      yield* vms.close(target, "lease");
      expect((yield* vms.state).sessions).toEqual([]);
      yield* vms.open(target, "lease");
      yield* vms.open(target);
      yield* vms.open(target, "lease");
      yield* vms.close(target, "lease");
      expect((yield* vms.state).sessions).toEqual([target]);
    }),
  ),
);

it.effect.each(["stop", "remove"] as const)(
  "%s revokes a VM across threads and preserves another VM in the same thread",
  (action) =>
    provide(
      Effect.gen(function* () {
        const { vms, requests } = yield* fixture({ machines: ["native-tile", "second-vm"] });
        const first = yield* vms.open({ name: "native-tile", threadId });
        yield* vms.tools(threadId, "native-tile");
        const second = yield* vms.open({ name: "second-vm", threadId });
        yield* vms.tools(threadId, "second-vm");
        const other = yield* vms.open({ name: "native-tile", threadId: otherThread });
        yield* vms.tools(otherThread, "native-tile");
        yield* vms[action]("native-tile");
        expect((yield* vms.state).sessions).toEqual([{ name: "second-vm", threadId }]);
        // Neither thread asked for this, so each one's next call says what took its session.
        for (const thread of [threadId, otherThread]) {
          const lost = yield* vms
            .exec(thread, { name: "native-tile", command: "id" })
            .pipe(Effect.flip);
          expect(lost).toMatchObject({
            reason: "not-open",
            closedBy: action === "stop" ? "suspend" : "delete",
          });
          expect(lost.message).toContain(action === "stop" ? "suspended" : "deleted");
        }
        for (const viewer of [first, other]) {
          expect(yield* vms.viewerUpstream(viewer.viewerPath.split("/")[3]!)).toBeNull();
        }
        expect(yield* vms.viewerUpstream(second.viewerPath.split("/")[3]!)).not.toBeNull();
        expect(
          requests
            .filter((request) => request.method === "DELETE")
            .map((request) => request.session),
        ).toEqual(["transport-1", "transport-3"]);
        expect(
          yield* vms.control(threadId, {
            name: "second-vm",
            tool: "click",
            arguments: { element_token: "transport-2:1" },
          }),
        ).toMatchObject({ structuredContent: { reused: true } });
      }),
    ),
);

it.effect.each(["disable", "dispose"] as const)(
  "%s revokes every VM connection and viewer",
  (action) =>
    provide(
      Effect.gen(function* () {
        const { vms, requests, viewers } = yield* Effect.scoped(
          Effect.gen(function* () {
            const fixtureValue = yield* fixture({ machines: ["native-tile", "second-vm"] });
            const { vms } = fixtureValue;
            const viewers = [];
            for (const [name, id] of [
              ["native-tile", threadId],
              ["second-vm", threadId],
              ["native-tile", otherThread],
            ] as const) {
              viewers.push(yield* vms.open({ name, threadId: id }));
              yield* vms.tools(id, name);
            }
            if (action === "disable") {
              yield* vms.configure(false);
              expect((yield* vms.state).sessions).toEqual([]);
              expect(
                fixtureValue.requests.filter((request) => request.method === "DELETE"),
              ).toHaveLength(3);
              for (const viewer of viewers) {
                expect(yield* vms.viewerUpstream(viewer.viewerPath.split("/")[3]!)).toBeNull();
              }
            }
            return { ...fixtureValue, viewers };
          }),
        );
        expect((yield* vms.state).sessions).toEqual([]);
        for (const viewer of viewers) {
          expect(yield* vms.viewerUpstream(viewer.viewerPath.split("/")[3]!)).toBeNull();
        }
        expect(
          requests
            .filter((request) => request.method === "DELETE")
            .map((request) => request.session)
            .sort(),
        ).toEqual(["transport-1", "transport-2", "transport-3"]);
      }),
    ),
);

it.effect.each(["refresh", "open", "stop", "remove"] as const)(
  "keeps the newer inventory after %s when an older refresh finishes last",
  (action) =>
    provide(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const status = action === "open" ? "stopped" : "ready";
        const oldInventory = output(
          json([{ name: "native-tile", status, location: "local", runtime: "lume" }]),
        );
        const { vms } = yield* fixture({
          status,
          list: (count) =>
            count === 1
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.as(oldInventory),
                )
              : action === "remove" && count === 3
                ? output("[]")
                : action === "refresh"
                  ? output(
                      json([
                        {
                          name: "native-tile",
                          status: "stopped",
                          location: "local",
                          runtime: "lume",
                        },
                      ]),
                    )
                  : undefined,
        });
        const refreshing = yield* vms.list.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        if (action === "refresh") yield* vms.list;
        else if (action === "open") yield* vms.open({ name: "native-tile", threadId });
        else yield* vms[action]("native-tile");
        const expected =
          action === "remove"
            ? []
            : [{ name: "native-tile", status: action === "open" ? "ready" : "stopped" }];
        expect((yield* vms.state).machines).toEqual(expected);
        yield* Deferred.succeed(finish, undefined);
        expect((yield* Fiber.join(refreshing)).machines).toEqual(expected);
        expect((yield* vms.state).machines).toEqual(expected);
      }),
    ),
);

it.effect("returns an acquired viewer even when the status refresh fails", () =>
  provide(
    Effect.gen(function* () {
      const { vms } = yield* fixture({
        list: (count) => (count === 2 ? output("", 1) : undefined),
      });
      const viewer = yield* vms.open({ name: "native-tile", threadId });
      expect(yield* vms.viewerUpstream(viewer.viewerPath.split("/")[3]!)).not.toBeNull();
      expect((yield* vms.state).sessions).toEqual([{ name: "native-tile", threadId }]);
    }),
  ),
);

it.effect("reconnects after transport loss without replaying uncertain guest input", () =>
  provide(
    Effect.gen(function* () {
      let failNext = true;
      const { vms, requests, calls } = yield* fixture({
        guestResponse: (method, _transport, _id, params) => {
          if (method === "tools/call" && params?.name === "click" && failNext) {
            failNext = false;
            return new Response(null, { status: 404 });
          }
        },
      });
      yield* vms.open({ name: "native-tile", threadId });
      const failed = yield* vms
        .control(threadId, { name: "native-tile", tool: "click", arguments: {} })
        .pipe(Effect.exit);
      expect(Exit.isFailure(failed)).toBe(true);
      expect(requests.filter((request) => request.params?.name === "click")).toHaveLength(1);
      yield* vms.tools(threadId, "native-tile");
      expect(requests.at(-1)).toMatchObject({ method: "tools/list", session: "transport-2" });
      expect(requests.filter((request) => request.method === "initialize")).toHaveLength(2);
      // The guest may have restarted with a new address or token.
      expect(calls.filter((call) => call.args.includes("config"))).toHaveLength(2);
    }),
  ),
);

it.effect("opens another VM in the same thread while a desktop is still starting", () =>
  provide(
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<ProcessRunner.ProcessRunOutput>();
      const { vms } = yield* fixture({
        list: () =>
          output(
            json([
              { name: "native-tile", status: "ready", location: "local", runtime: "lume" },
              { name: "second-vm", status: "ready", location: "local", runtime: "lume" },
            ]),
          ),
        view: (count) =>
          count === 1
            ? Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(finish)))
            : Effect.succeed(ticket("/viewer/#ticket=second")),
      });
      const opening = yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.forkChild);
      yield* Deferred.await(starting);
      const second = yield* vms.open({ name: "second-vm", threadId });
      expect(second.name).toBe("second-vm");
      yield* Deferred.succeed(finish, ticket("/viewer/#ticket=first"));
      yield* Fiber.join(opening);
    }),
  ),
);

it.effect("a running guest command holds up neither other threads nor closing its view", () =>
  provide(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { vms } = yield* fixture({
        status: "ready",
        exec: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as(output(json({ stdout: "", stderr: "", returncode: 0 }))),
        ),
      });
      yield* vms.open({ name: "native-tile", threadId });
      yield* vms.open({ name: "native-tile", threadId: otherThread });
      const running = yield* vms
        .exec(threadId, { name: "native-tile", command: "xcodebuild test" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* vms.control(otherThread, { name: "native-tile", tool: "click", arguments: {} });
      yield* vms.screenshot(otherThread, "native-tile").pipe(Effect.ignore);
      yield* vms.close({ name: "native-tile", threadId });
      expect((yield* vms.state).sessions).toEqual([{ name: "native-tile", threadId: otherThread }]);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(running);
    }),
  ),
);

it.effect("does not broadcast an inventory refresh that changed nothing", () =>
  provide(
    Effect.gen(function* () {
      const { vms } = yield* fixture();
      yield* vms.list;
      const changes = yield* vms.subscribe;
      yield* vms.list;
      expect(yield* PubSub.takeUpTo(changes, 10)).toEqual([]);
    }),
  ),
);

it.effect("preserves guest tokens after a rejected tool request", () =>
  provide(
    Effect.gen(function* () {
      let rejectNext = true;
      const { vms, requests } = yield* fixture({
        guestResponse: (method, _session, id, params) => {
          if (method === "tools/call" && params?.name === "click" && rejectNext) {
            rejectNext = false;
            return new Response(
              json({
                jsonrpc: "2.0",
                id,
                error: { code: -32602, message: "Invalid tool arguments" },
              }),
              { headers: { "content-type": "application/json" } },
            );
          }
        },
      });
      yield* vms.open({ name: "native-tile", threadId });
      const failed = yield* vms
        .control(threadId, { name: "native-tile", tool: "click", arguments: {} })
        .pipe(Effect.exit);
      expect(Exit.isFailure(failed)).toBe(true);
      yield* vms.tools(threadId, "native-tile");
      expect(requests.at(-1)?.session).toBe("transport-1");
      expect(requests.filter((request) => request.method === "initialize")).toHaveLength(1);
    }),
  ),
);

it.effect("evicts a failed tools transport before the next guest request", () =>
  provide(
    Effect.gen(function* () {
      let failNext = true;
      const { vms, requests, calls } = yield* fixture({
        guestResponse: (method) => {
          if (method === "tools/list" && failNext) {
            failNext = false;
            return new Response(null, { status: 503 });
          }
        },
      });
      yield* vms.open({ name: "native-tile", threadId });
      const failed = yield* vms.tools(threadId, "native-tile").pipe(Effect.exit);
      expect(Exit.isFailure(failed)).toBe(true);
      yield* vms.control(threadId, { name: "native-tile", tool: "click", arguments: {} });
      expect(requests.at(-1)).toMatchObject({ method: "tools/call", session: "transport-2" });
      expect(requests.filter((request) => request.method === "tools/list")).toHaveLength(1);
      expect(calls.filter((call) => call.args.includes("config"))).toHaveLength(2);
    }),
  ),
);

it.effect.each(["stop", "remove"] as const)(
  "commits successful %s even when the inventory refresh fails",
  (action) =>
    provide(
      Effect.gen(function* () {
        const { vms, calls } = yield* fixture({
          list: (count) => (count === 3 ? output("", 1) : undefined),
        });
        const viewer = yield* vms.open({ name: "native-tile", threadId });
        yield* vms[action]("native-tile");
        const current = yield* vms.state;
        expect(current.sessions).toEqual([]);
        expect(current.machines).toEqual(
          action === "remove" ? [] : [{ name: "native-tile", status: "stopped" }],
        );
        expect(yield* vms.viewerUpstream(viewer.viewerPath.split("/")[3]!)).toBeNull();
        expect(calls.filter((call) => call.args.includes("ls"))).toHaveLength(3);
        expect(
          calls.filter((call) => call.args.includes(action === "remove" ? "rm" : "suspend")),
        ).toHaveLength(1);
      }),
    ),
);

it.effect.each(["stop", "remove"] as const)(
  "keeps the current power state when the %s command fails",
  (action) =>
    provide(
      Effect.gen(function* () {
        const { vms, calls } = yield* fixture({ power: output("", 1) });
        const viewer = yield* vms.open({ name: "native-tile", threadId });
        const error = yield* vms[action]("native-tile").pipe(Effect.flip);
        expect(error.reason).toBe("command-failed");
        expect(error.operation).toBe(action === "remove" ? "delete" : "stop");
        expect((yield* vms.state).machines).toEqual([{ name: "native-tile", status: "ready" }]);
        expect((yield* vms.state).sessions).toEqual([{ name: "native-tile", threadId }]);
        expect(yield* vms.viewerUpstream(viewer.viewerPath.split("/")[3]!)).not.toBeNull();
        expect(calls.filter((call) => call.args.includes("ls"))).toHaveLength(2);
      }),
    ),
);

it.effect(
  "disables the guest cursor once per implicit or named session and preserves explicit choices",
  () =>
    provide(
      Effect.gen(function* () {
        const { vms, requests } = yield* fixture({ machines: ["native-tile", "second-vm"] });
        yield* vms.open({ name: "native-tile", threadId });
        for (const args of [{}, { session: "calculator" }, {}, { session: "calculator" }]) {
          yield* vms.control(threadId, { name: "native-tile", tool: "click", arguments: args });
        }
        const toolCalls = () => requests.filter((request) => request.method === "tools/call");
        expect(toolCalls().map((request) => request.params)).toEqual([
          { name: "set_agent_cursor_enabled", arguments: { enabled: false } },
          { name: "click", arguments: {} },
          {
            name: "set_agent_cursor_enabled",
            arguments: { enabled: false, session: "calculator" },
          },
          { name: "click", arguments: { session: "calculator" } },
          { name: "click", arguments: {} },
          { name: "click", arguments: { session: "calculator" } },
        ]);
        for (const args of [
          { enabled: true },
          { enabled: true, session: "calculator" },
          { enabled: true, session: "explicit-first" },
        ]) {
          yield* vms.control(threadId, {
            name: "native-tile",
            tool: "set_agent_cursor_enabled",
            arguments: args,
          });
          yield* vms.control(threadId, {
            name: "native-tile",
            tool: "click",
            arguments: "session" in args ? { session: args.session } : {},
          });
        }
        expect(
          toolCalls().filter((request) => request.params?.name === "set_agent_cursor_enabled"),
        ).toHaveLength(5);
        yield* vms.open({ name: "native-tile", threadId: otherThread });
        yield* vms.control(otherThread, {
          name: "native-tile",
          tool: "click",
          arguments: { session: "calculator" },
        });
        yield* vms.open({ name: "second-vm", threadId });
        yield* vms.control(threadId, {
          name: "second-vm",
          tool: "click",
          arguments: { session: "calculator" },
        });
        expect(
          toolCalls()
            .filter((request) => request.params?.name === "set_agent_cursor_enabled")
            .map((request) => request.session),
        ).toEqual([
          "transport-1",
          "transport-1",
          "transport-1",
          "transport-1",
          "transport-1",
          "transport-2",
          "transport-3",
        ]);
      }),
    ),
);

it.effect.each([undefined, "calculator"])(
  "reconfigures a revived cursor session %s after start_session",
  (session) =>
    provide(
      Effect.gen(function* () {
        let ended = false;
        const { vms, requests } = yield* fixture({
          guestResponse: (method, _transport, id, params) => {
            if (method !== "tools/call") return;
            const name = params?.name;
            const reply = (result: unknown) =>
              new Response(json({ jsonrpc: "2.0", id, result }), {
                headers: { "content-type": "application/json" },
              });
            if (name === "start_session") {
              const revived = ended;
              ended = false;
              return reply({ content: [], structuredContent: { revived } });
            }
            if (ended)
              return reply({
                content: [],
                isError: true,
                structuredContent: { code: "session_ended" },
              });
            if (name === "end_session") ended = true;
          },
        });
        const args = session ? { session } : {};
        yield* vms.open({ name: "native-tile", threadId });
        for (const tool of [
          "click",
          "end_session",
          "click",
          "start_session",
          "click",
          "start_session",
          "click",
        ]) {
          const result = yield* vms.control(threadId, {
            name: "native-tile",
            tool,
            arguments: args,
          });
          if (tool === "click" && ended) expect(result.isError).toBe(true);
        }
        expect(
          requests
            .filter((request) => request.method === "tools/call")
            .map((request) => request.params?.name),
        ).toEqual([
          "set_agent_cursor_enabled",
          "click",
          "end_session",
          "set_agent_cursor_enabled",
          "click", // The ended label rejects setup and input alike.
          "start_session",
          "set_agent_cursor_enabled",
          "click",
          "start_session",
          "click",
        ]);
      }),
    ),
);

it.effect.each(["tool", "rpc", "transport"] as const)(
  "cursor setup %s failure still delivers the requested input once",
  (failure) =>
    provide(
      Effect.gen(function* () {
        let failNext = true;
        const { vms, requests } = yield* fixture({
          guestResponse: (method, transport, id, params) => {
            if (
              method !== "tools/call" ||
              params?.name !== "set_agent_cursor_enabled" ||
              transport !== "transport-1" ||
              !failNext
            )
              return;
            failNext = false;
            if (failure === "transport") return new Response(null, { status: 503 });
            return new Response(
              json({
                jsonrpc: "2.0",
                id,
                ...(failure === "rpc"
                  ? { error: { code: -32602, message: "rejected" } }
                  : { result: { content: [], isError: true } }),
              }),
              { headers: { "content-type": "application/json" } },
            );
          },
        });
        yield* vms.open({ name: "native-tile", threadId });
        const first = yield* vms.control(threadId, {
          name: "native-tile",
          tool: "click",
          arguments: {},
        });
        expect(first.isError).toBeFalsy();
        expect(requests.filter((request) => request.params?.name === "click")).toHaveLength(1);
        yield* vms.open({ name: "native-tile", threadId: otherThread });
        yield* vms.control(otherThread, { name: "native-tile", tool: "click", arguments: {} });
        yield* vms.control(threadId, { name: "native-tile", tool: "click", arguments: {} });
        expect(requests.filter((request) => request.params?.name === "click")).toHaveLength(3);
        expect(
          requests.filter((request) => request.params?.name === "set_agent_cursor_enabled"),
        ).toHaveLength(2);
      }),
    ),
);

it.effect("clears cursor setup after session_ended and leaves failed revival untouched", () =>
  provide(
    Effect.gen(function* () {
      let clicks = 0;
      let starts = 0;
      const { vms, requests } = yield* fixture({
        guestResponse: (method, _transport, id, params) => {
          if (method !== "tools/call") return;
          const name = params?.name;
          const result =
            name === "click" && ++clicks === 2
              ? { content: [], isError: true, structuredContent: { code: "session_ended" } }
              : name === "start_session"
                ? ++starts === 1
                  ? {
                      content: [],
                      isError: true,
                      structuredContent: { code: "session_unavailable" },
                    }
                  : { content: [], structuredContent: { revived: true } }
                : undefined;
          if (result)
            return new Response(json({ jsonrpc: "2.0", id, result }), {
              headers: { "content-type": "application/json" },
            });
        },
      });
      yield* vms.open({ name: "native-tile", threadId });
      for (const tool of ["click", "click", "start_session", "start_session", "click"]) {
        yield* vms.control(threadId, {
          name: "native-tile",
          tool,
          arguments: { session: "calculator" },
        });
      }
      expect(
        requests
          .filter((request) => request.method === "tools/call")
          .map((request) => request.params?.name),
      ).toEqual([
        "set_agent_cursor_enabled",
        "click",
        "click",
        "start_session",
        "start_session",
        "set_agent_cursor_enabled",
        "click",
      ]);
      expect(clicks).toBe(3);
    }),
  ),
);

it.effect("a closed or reopened session reports its own reason, not another thread's", () =>
  provide(
    Effect.gen(function* () {
      const { vms } = yield* fixture();
      const run = (thread: ThreadId) =>
        vms.exec(thread, { name: "native-tile", command: "id" }).pipe(Effect.flip);
      expect((yield* run(threadId)).closedBy).toBeUndefined();
      yield* vms.open({ name: "native-tile", threadId });
      yield* vms.open({ name: "native-tile", threadId: otherThread });
      yield* vms.close({ name: "native-tile", threadId });
      expect((yield* run(threadId)).closedBy).toBe("close");
      expect(yield* vms.otherSessions(threadId, "native-tile")).toBe(1);
      yield* vms.stop("native-tile");
      // The suspend ended only the other thread's session; this one was already closed.
      expect((yield* run(threadId)).closedBy).toBe("close");
      expect((yield* run(otherThread)).closedBy).toBe("suspend");
      yield* vms.open({ name: "native-tile", threadId });
      yield* vms.exec(threadId, { name: "native-tile", command: "id" });
      yield* vms.configure(false);
      yield* vms.configure(true);
      expect((yield* run(threadId)).closedBy).toBe("disable");
    }),
  ),
);

it.effect("bulk shutdown cannot suspend a VM closed while device shutdown was pending", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls } = yield* fixture();
      yield* vms.open({ name: "native-tile", threadId });
      const devicesClosed = yield* Deferred.make<void>();
      const [session] = (yield* vms.state).sessions;
      const pending = yield* Deferred.await(devicesClosed).pipe(
        Effect.andThen(vms.stop(session!.name, { forThread: threadId, preserve: true })),
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* vms.close({ name: "native-tile", threadId });
      yield* Deferred.succeed(devicesClosed, undefined);
      expect((yield* Fiber.join(pending)).reason).toBe("not-open");
      expect(calls.some((call) => call.args.includes("suspend"))).toBe(false);
    }),
  ),
);

it.effect("an agent's suspend counts a thread whose open is still waiting for its viewer", () =>
  provide(
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const viewer = ticket("/viewer/#ticket=t");
      const { vms, calls } = yield* fixture({
        view: (count) =>
          count === 1
            ? Deferred.succeed(starting, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as(viewer),
              )
            : Effect.succeed(viewer),
      });
      const suspended = () => calls.some((call) => call.args.includes("suspend"));
      const opening = yield* vms
        .open({ name: "native-tile", threadId: otherThread })
        .pipe(Effect.forkChild);
      yield* Deferred.await(starting);
      // The other thread has no session yet, so only a check under the lock sees it.
      expect(yield* vms.otherSessions(threadId, "native-tile")).toBe(0);
      const stopping = yield* vms
        .stop("native-tile", { forThread: threadId })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(opening);
      expect(yield* Fiber.join(stopping)).toMatchObject({ reason: "shared", otherThreads: 1 });
      expect(suspended()).toBe(false);
      // The panel's suspend is the user's and still ends every thread's session.
      yield* vms.stop("native-tile");
      expect(suspended()).toBe(true);
    }),
  ),
);

it.effect("runs a background job from a file and reads its state without a long-lived call", () =>
  provide(
    Effect.gen(function* () {
      const scripts: string[] = [];
      let reply = "/Users/lume/.t3-vm-jobs/job/log\n";
      const { vms, calls } = yield* fixture({
        exec: (script) => {
          scripts.push(script);
          return output(json({ stdout: reply, stderr: "", returncode: 0 }));
        },
      });
      yield* vms.open({ name: "native-tile", threadId });
      const command = "xcodebuild test -scheme 'Acme App' && echo \"it's done\"";
      const started = yield* vms.exec(threadId, {
        name: "native-tile",
        command,
        cwd: "/Users/lume/my app",
        background: true,
      });
      expect(started).toEqual({
        jobId: expect.stringMatching(/^[a-f0-9]{12}$/),
        logPath: "/Users/lume/.t3-vm-jobs/job/log",
      });
      if (!("jobId" in started)) return;
      // The start call returns at once, so it never waits on the job's own duration.
      expect(calls.at(-1)?.args.slice(7, 9)).toEqual(["--timeout", "60"]);
      const start = scripts.at(-1)!;
      expect(start).toContain(`"$HOME/.t3-vm-jobs/${started.jobId}"`);
      // Single-quoted for the file write, so the guest shell expands nothing in it.
      expect(start).toContain(
        `'xcodebuild test -scheme '\\''Acme App'\\'' && echo "it'\\''s done"'`,
      );
      expect(start).toContain("cd '/Users/lume/my app' && sh \"$d/command\"");

      reply = "T3JOB running\n/Users/lume/.t3-vm-jobs/job/log\nCompiling\nLinking";
      expect(yield* vms.job(threadId, { name: "native-tile", jobId: started.jobId })).toEqual({
        state: "running",
        exitCode: null,
        output: "Compiling\nLinking",
        logPath: "/Users/lume/.t3-vm-jobs/job/log",
      });
      expect(scripts.at(-1)).toContain("tail -c 16000");
      expect(scripts.at(-1)).not.toContain("kill -TERM");

      reply = "T3JOB exited 65\n/Users/lume/.t3-vm-jobs/job/log\n** TEST FAILED **";
      expect(
        yield* vms.job(threadId, {
          name: "native-tile",
          jobId: started.jobId,
          tailBytes: 500,
          stop: true,
        }),
      ).toMatchObject({ state: "exited", exitCode: 65, output: "** TEST FAILED **" });
      expect(scripts.at(-1)).toContain("tail -c 500");
      // A stop that found only the outer shell left `sleep 600` running in the guest.
      expect(scripts.at(-1)).toContain('tree "$c"');
      // A wrapper killed mid-write once left an empty exit file, read as exit code 0.
      reply = "T3JOB exited \n/Users/lume/.t3-vm-jobs/job/log\n";
      expect(yield* vms.job(threadId, { name: "native-tile", jobId: started.jobId })).toMatchObject(
        { state: "exited", exitCode: null },
      );

      reply = "T3JOB lost\n/Users/lume/.t3-vm-jobs/job/log\n";
      expect(yield* vms.job(threadId, { name: "native-tile", jobId: started.jobId })).toMatchObject(
        { state: "lost", exitCode: null },
      );
      reply = "T3JOB missing\n";
      expect(
        (yield* vms.job(threadId, { name: "native-tile", jobId: started.jobId }).pipe(Effect.flip))
          .reason,
      ).toBe("not-found");
      expect(
        (yield* vms
          .job(otherThread, { name: "native-tile", jobId: started.jobId })
          .pipe(Effect.flip)).reason,
      ).toBe("not-open");
    }),
  ),
);

// The guest is macOS; the scripts are POSIX sh, so a Linux or macOS host runs them as written.
it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "stopping a job ends a child that ignores TERM before reporting it exited",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* HostProcess.Environment;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-job-" });
      let survivor: number | undefined;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (survivor !== undefined) process.kill(survivor, "SIGKILL");
        }).pipe(Effect.ignore),
      );
      // The stop's half-second waits shrink so the TERM grace period passes quickly.
      const bin = path.join(home, "bin");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(path.join(bin, "sleep"), "#!/bin/sh\nexec /bin/sleep 0.05\n");
      yield* fs.chmod(path.join(bin, "sleep"), 0o755);
      // Synchronous, so no process supervisor ends the backgrounded job with its starter.
      const sh = (script: string, PATH = environment.PATH) =>
        Effect.sync(() =>
          NodeChildProcess.execFileSync("sh", ["-c", script], {
            env: { ...environment, HOME: home, PATH },
            encoding: "utf8",
          }),
        );
      const ready = path.join(home, "ready");
      yield* sh(`mkfifo "${ready}"`);
      // The job's shell dies on TERM, so its wrapper records 143 while the child lives on.
      yield* sh(
        VirtualMachineService.startJobScript(
          "job",
          `sh -c 'trap "" TERM; echo $$ > "$HOME/ready"; exec /bin/sleep 30' & wait`,
          undefined,
        ),
      );
      survivor = Number(yield* fs.readFileString(ready));
      const stopped = yield* sh(
        VirtualMachineService.readJobScript("job", 0, true),
        `${bin}:${environment.PATH}`,
      );
      expect(stopped.split("\n")[0]).toBe("T3JOB exited 143");
      expect(() => process.kill(survivor!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      survivor = undefined;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a job whose saved PID now names another process reads as lost and is never signalled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* HostProcess.Environment;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-job-" });
      // Stands in for an unrelated process that took the job's PID after a guest reboot.
      const stranger = NodeChildProcess.spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => stranger.kill("SIGKILL")).pipe(Effect.ignore),
      );
      const sh = (script: string) =>
        Effect.sync(() =>
          NodeChildProcess.execFileSync("sh", ["-c", script], {
            env: { ...environment, HOME: home },
            encoding: "utf8",
          }),
        );
      const directory = path.join(home, ".t3-vm-jobs", "job");
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "log"), "");
      yield* fs.writeFileString(path.join(directory, "pid"), `${stranger.pid}\n`);
      yield* fs.writeFileString(
        path.join(directory, "id"),
        "previous-boot Mon Jan  1 00:00:00 2024\n",
      );
      expect((yield* sh(VirtualMachineService.readJobScript("job", 0, false))).split("\n")[0]).toBe(
        "T3JOB lost",
      );
      expect((yield* sh(VirtualMachineService.readJobScript("job", 0, true))).split("\n")[0]).toBe(
        "T3JOB lost",
      );
      expect(() => process.kill(stranger.pid!, 0)).not.toThrow();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a running job reads as running while its saved identity matches",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const environment = yield* HostProcess.Environment;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-job-" });
      const sh = (script: string) =>
        Effect.sync(() =>
          NodeChildProcess.execFileSync("sh", ["-c", script], {
            env: { ...environment, HOME: home },
            encoding: "utf8",
          }),
        );
      yield* Effect.addFinalizer(() =>
        sh(VirtualMachineService.readJobScript("job", 0, true)).pipe(Effect.ignore),
      );
      yield* sh(VirtualMachineService.startJobScript("job", "exec /bin/sleep 30", undefined));
      expect((yield* sh(VirtualMachineService.readJobScript("job", 0, false))).split("\n")[0]).toBe(
        "T3JOB running",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("downloads a guest file into the workspace and refuses targets outside it", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, root, fs, path } = yield* fixture();
      yield* vms.open({ name: "native-tile", threadId });
      const workspace = path.join(root, "workspace");
      yield* fs.makeDirectory(path.join(workspace, "results"), { recursive: true });
      const outside = path.join(root, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(path.join(outside, "secret.txt"), "host file");
      yield* fs.symlink(outside, path.join(workspace, "escape"));
      yield* fs.symlink(path.join(outside, "secret.txt"), path.join(workspace, "link.txt"));
      // Its stat follows the link and reports a missing file, which a new file may replace.
      yield* fs.symlink(path.join(outside, "planted.txt"), path.join(workspace, "dangling.txt"));
      const context = yield* Layer.build(layerWorkspaceThread(workspace));
      const download = (relativePath: string) =>
        vms
          .download(threadId, { name: "native-tile", guestPath: "/tmp/tests.xml", relativePath })
          .pipe(Effect.provide(context));
      // A parent symlink, an existing symlink, a directory, and plain traversal all leave the workspace.
      for (const relativePath of [
        "../outside/new.txt",
        path.join(outside, "new.txt"),
        "escape/new.txt",
        "link.txt",
        "dangling.txt",
        "results",
        ".",
      ]) {
        expect((yield* download(relativePath).pipe(Effect.flip)).reason).toBe("not-found");
      }
      expect((yield* download("missing/tests.xml").pipe(Effect.flip)).reason).toBe("storage");
      expect(calls.some((call) => call.args.includes("cp"))).toBe(false);
      expect(yield* fs.readFileString(path.join(outside, "secret.txt"))).toBe("host file");
      expect(yield* fs.exists(path.join(outside, "planted.txt"))).toBe(false);

      const target = path.join(yield* fs.realPath(workspace), "results", "tests.xml");
      expect(yield* download("results/tests.xml")).toEqual({ bytes: 10 });
      expect(calls.at(-1)?.args.slice(4)).toEqual([
        "sandbox",
        "cp",
        "local:native-tile:/tmp/tests.xml",
        target,
      ]);
      // A second run replaces the regular file the first one wrote.
      expect(yield* download("results/tests.xml")).toEqual({ bytes: 10 });
    }),
  ),
);

it.effect.each([
  {
    name: "a guest with Xcode and SIP off",
    stdout: [
      "macos=27.2",
      "cpu=12",
      "memory=17179869184",
      "diskFreeKb=73400320",
      "user=lume",
      "xcode=Xcode 27.2",
      "swift=Apple Swift version 6.4 (swiftlang-6.4.0.1 clang-1800.0.1)",
      "brew=",
      "sip=System Integrity Protection status: disabled.",
      "sudo=",
    ].join("\n"),
    expected: {
      macos: "27.2",
      cpu: 12,
      memoryGb: 16,
      diskFreeGb: 70,
      user: "lume",
      xcode: "Xcode 27.2",
      swift: "Apple Swift version 6.4 (swiftlang-6.4.0.1 clang-1800.0.1)",
      homebrew: false,
      sipEnabled: false,
      passwordlessSudo: false,
    },
  },
  {
    name: "Command Line Tools only",
    stdout:
      "macos=26.5.2\ncpu=4\nmemory=8589934592\ndiskFreeKb=\nuser=lume\nxcode=\nswift=Swift 6.3.3\nbrew=/opt/homebrew/bin/brew\nsip=System Integrity Protection status: enabled.\nsudo=yes\n",
    expected: {
      macos: "26.5.2",
      cpu: 4,
      memoryGb: 8,
      diskFreeGb: null,
      user: "lume",
      xcode: null,
      swift: "Swift 6.3.3",
      homebrew: true,
      sipEnabled: true,
      passwordlessSudo: true,
    },
  },
  { name: "a shell that printed nothing usable", stdout: "zsh: command not found", expected: null },
])("reads what a guest can build: $name", ({ stdout, expected }) =>
  Effect.sync(() => {
    expect(VirtualMachineService.parseGuestProbe(stdout)).toEqual(expected);
  }),
);

it.effect("probes a guest once and again only after it is deleted", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls } = yield* fixture({
        exec: () => output(json({ stdout: "macos=27.2\nuser=lume\n", stderr: "", returncode: 0 })),
      });
      const probes = () => calls.filter((call) => call.args.includes("exec")).length;
      expect((yield* vms.inspect(threadId, "native-tile").pipe(Effect.flip)).reason).toBe(
        "not-open",
      );
      yield* vms.open({ name: "native-tile", threadId });
      expect(yield* vms.inspect(threadId, "native-tile")).toMatchObject({ macos: "27.2" });
      yield* vms.stop("native-tile");
      yield* vms.open({ name: "native-tile", threadId });
      yield* vms.inspect(threadId, "native-tile");
      expect(probes()).toBe(1);
      expect(Object.keys(yield* vms.knownGuests)).toEqual(["native-tile"]);
      yield* vms.remove("native-tile");
      expect(yield* vms.knownGuests).toEqual({});
    }),
  ),
);

it.effect("lists every macOS VM in Lume's store and marks the ones T3 cannot open", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls } = yield* fixture({
        lume: output(
          `[2026-11-14T07:00:00Z] INFO: Listing VMs\n${json([
            {
              name: "native-tile",
              status: "running",
              os: "macOS",
              cpuCount: 4,
              memorySize: 8589934592,
            },
            {
              name: "ci-base",
              status: "stopped",
              os: "macOS",
              cpuCount: 12,
              memorySize: 17179869184,
            },
            { name: "nt-ci-1", status: "running", os: "macOS" },
            { name: "ubuntu", status: "running", os: "linux", cpuCount: 2, memorySize: 2147483648 },
          ])}`,
        ),
      });
      yield* vms.list;
      expect(yield* vms.hostInventory).toEqual({
        runningLimit: 2,
        machines: [
          { name: "native-tile", status: "running", cpu: 4, memoryGb: 8, managed: true },
          { name: "ci-base", status: "stopped", cpu: 12, memoryGb: 16, managed: false },
          { name: "nt-ci-1", status: "running", cpu: null, memoryGb: null, managed: false },
        ],
      });
      expect(calls.at(-1)).toMatchObject({ command: "lume", args: ["ls", "--format", "json"] });
      const broken = yield* fixture({ lume: output("lume: daemon not reachable", 1) });
      yield* broken.vms.list;
      expect(yield* broken.vms.hostInventory.pipe(Effect.flip)).toMatchObject({
        reason: "command-failed",
        command: "lume ls",
      });
    }),
  ),
);

it.effect("clones only a stopped VM, through a fork or Lume rather than a download", () =>
  provide(
    Effect.gen(function* () {
      const running = yield* fixture({ machines: ["base"], status: "ready" });
      expect(
        (yield* running.vms
          .create({ name: "copy", cpu: 4, memoryGb: 8, from: "base" })
          .pipe(Effect.flip)).reason,
      ).toBe("source-running");
      expect(
        (yield* running.vms
          .create({ name: "copy", cpu: 4, memoryGb: 8, from: "elsewhere" })
          .pipe(Effect.flip)).reason,
      ).toBe("not-found");
      expect(running.calls.some((call) => call.args.includes("fork"))).toBe(false);

      const suspended = yield* fixture({
        machines: ["base"],
        lume: output(json([inventoryHost("base", { savedState: true })])),
      });
      const recordsDir = suspended.path.join(suspended.root, "userdata", "virtual-machines", "cua");
      yield* suspended.fs.makeDirectory(recordsDir, { recursive: true });
      yield* suspended.fs.writeFileString(
        suspended.path.join(recordsDir, "base.json"),
        json({ image_info: { variant: "lume" }, forked_from: "original" }),
      );
      const error = yield* suspended.vms
        .create({ name: "copy", cpu: 4, memoryGb: 8, from: "base" })
        .pipe(Effect.flip);
      expect(error.message).toContain("saved memory");
      expect(suspended.calls.some((call) => call.args.includes("fork"))).toBe(false);
      expect((yield* suspended.vms.state).operations).toEqual([]);

      const { vms, calls } = yield* fixture({ machines: ["base"] });
      // The first refresh publishes availability; subscribing after it leaves only the clone's states.
      yield* vms.list;
      const subscription = yield* vms.subscribe;
      yield* vms.create({ name: "copy", cpu: 4, memoryGb: 8, from: "base" });
      yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((state) => state.operations.length === 0),
        Stream.runHead,
      );
      expect(calls.find((call) => call.args.includes("fork"))?.args.slice(4)).toEqual([
        "sandbox",
        "fork",
        "local:base",
        "copy",
      ]);
      expect(calls.some((call) => call.args.includes("create"))).toBe(false);

      // A Lume VM that Cua did not make is cloned with Lume, and only the clone is registered.
      const outside = yield* fixture({
        lume: output(
          json([
            {
              name: "macos27-base",
              status: "stopped",
              os: "macOS",
              cpuCount: 8,
              memorySize: 10 * 1024 ** 3,
            },
            { name: "nt-ci-1", status: "running", os: "macOS" },
          ]),
        ),
      });
      yield* outside.vms.list;
      const rejected = (input: { name: string; from: string }) =>
        outside.vms.create({ ...input, cpu: 4, memoryGb: 8 }).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      expect(yield* rejected({ name: "copy", from: "nt-ci-1" })).toBe("source-running");
      expect(yield* rejected({ name: "nt-ci-1", from: "macos27-base" })).toBe("already-exists");
      const records = outside.path.join(outside.root, "userdata", "virtual-machines", "cua");
      const record = Effect.fn("record")(function* (name: string) {
        const file = outside.path.join(records, `${name}.json`);
        return {
          mode: Number((yield* outside.fs.stat(file)).mode) & 0o777,
          contents: JSON.parse(yield* outside.fs.readFileString(file)),
        };
      });
      for (const name of ["m27-a", "m27-b"]) {
        const done = yield* outside.vms.subscribe;
        yield* outside.vms.create({ name, cpu: 4, memoryGb: 8, from: "macos27-base" });
        yield* Stream.fromSubscription(done).pipe(
          Stream.filter((state) => state.operations.length === 0),
          Stream.runHead,
        );
      }
      expect(
        outside.calls.filter((call) => call.args[0] === "clone").map((call) => call.args),
      ).toEqual([
        ["clone", "macos27-base", "m27-a"],
        ["clone", "macos27-base", "m27-b"],
      ]);
      expect(outside.calls.some((call) => ["fork", "create"].includes(call.args[5]!))).toBe(false);
      const first = yield* record("m27-a");
      const second = yield* record("m27-b");
      expect(first.mode).toBe(0o600);
      expect(first.contents).toMatchObject({
        name: "m27-a",
        runtime_type: "lume",
        cpu_count: 8,
        memory_mb: 10240,
        status: "stopped",
        image_info: { spacesd: true },
      });
      // Each clone gets its own guest token, which Cua shares with the guest at every start.
      expect(first.contents.env_token).toMatch(/^[a-f0-9]{64}$/);
      expect(second.contents.env_token).not.toBe(first.contents.env_token);
      const vmm = outside.path.join(outside.root, ".cua", "vmm", "lume", "m27-a");
      const token = outside.path.join(vmm, "setup", "env-token");
      expect(yield* outside.fs.readFileString(token)).toBe(first.contents.env_token);
      expect(Number((yield* outside.fs.stat(token)).mode) & 0o777).toBe(0o600);
      expect(yield* outside.fs.readFileString(outside.path.join(vmm, "ports.json"))).toBe("[3211]");
      expect(
        yield* outside.fs.exists(
          outside.path.join(outside.root, ".cua", "vmm", "lume", "macos27-base"),
        ),
      ).toBe(false);
    }),
  ),
);

/** A host with Lume VMs outside Cua, whose Cua listing shows each one once it is registered. */
const lumeHost = Effect.fn("vm.lumeHost")(function* () {
  let registered = (_name: string): Effect.Effect<boolean> => Effect.succeed(false);
  // `hold` pauses the next Cua listing after it has read the host, as a slow refresh would.
  const control: {
    status: string;
    hold?: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> };
  } = { status: "stopped" };
  const base = yield* fixture({
    lume: output(
      json([
        {
          name: "macos27-base",
          status: "stopped",
          os: "macOS",
          cpuCount: 8,
          memorySize: 8 * 1024 ** 3,
        },
        { name: "second-base", status: "stopped", os: "macOS" },
        { name: "busy-base", status: "running", os: "macOS" },
        { name: "cua-base-1", status: "stopped", os: "macOS" },
        { name: "ubuntu", status: "stopped", os: "linux" },
        { name: "native-tile", status: "stopped", os: "macOS" },
      ]),
    ),
    list: () =>
      Effect.gen(function* () {
        const adopted: Array<string> = [];
        for (const name of ["macos27-base", "second-base"])
          if (yield* registered(name)) adopted.push(name);
        const reply = output(
          json([
            { name: "native-tile", status: "stopped", location: "local", runtime: "lume" },
            ...adopted.map((name) => ({
              name,
              status: control.status,
              location: "local",
              runtime: "lume",
            })),
          ]),
        );
        const hold = control.hold;
        delete control.hold;
        if (hold) {
          yield* Deferred.succeed(hold.entered, undefined);
          yield* Deferred.await(hold.release);
        }
        return reply;
      }),
  });
  const { fs, path, root } = base;
  const records = path.join(root, "userdata", "virtual-machines", "cua");
  const vmm = path.join(root, ".cua", "vmm", "lume");
  registered = (name) =>
    fs.exists(path.join(records, `${name}.json`)).pipe(Effect.orElseSucceed(() => false));
  // Cua lists what it made, its cached bases included; those stay Cua's.
  yield* fs.makeDirectory(path.join(vmm, "owned"), { recursive: true });
  yield* fs.writeFileString(path.join(vmm, "owned", "cua-base-1.json"), "{}");
  const hold = Effect.fn("vm.lumeHost.hold")(function* () {
    const next = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
    control.hold = next;
    return next;
  });
  return { ...base, control, records, vmm, hold, registered: (name: string) => registered(name) };
});

it.effect("adopts a Lume VM made outside Cua in place and only unregisters it on removal", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, fs, path, root, control, records, vmm, registered } = yield* lumeHost();

      expect((yield* vms.list).external).toEqual([
        { name: "busy-base", status: "running" },
        { name: "macos27-base", status: "stopped" },
        { name: "second-base", status: "stopped" },
      ]);
      const refused = (name: string) =>
        vms.adopt(name).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      expect(yield* refused("busy-base")).toBe("source-running");
      expect(yield* refused("cua-base-1")).toBe("not-found");

      const adopted = yield* vms.adopt("macos27-base");
      expect(adopted.machines).toContainEqual({
        name: "macos27-base",
        status: "stopped",
        adopted: true,
      });
      expect(adopted.external).toEqual([
        { name: "busy-base", status: "running" },
        { name: "second-base", status: "stopped" },
      ]);
      expect(calls.some((call) => call.args[0] === "clone")).toBe(false);
      const record = JSON.parse(yield* fs.readFileString(path.join(records, "macos27-base.json")));
      expect(record).toMatchObject({ name: "macos27-base", cpu_count: 8, memory_mb: 8192 });
      const token = path.join(vmm, "macos27-base", "setup", "env-token");
      expect(yield* fs.readFileString(token)).toBe(record.env_token);
      // CCode must still know after a restart that this VM is the user's, never its own to delete.
      const adoptedFile = path.join(root, "userdata", "virtual-machines", "adopted.json");
      expect(JSON.parse(yield* fs.readFileString(adoptedFile))).toEqual(["macos27-base"]);

      // Removing a running adopted VM suspends it and unregisters it; Lume keeps it.
      control.status = "ready";
      yield* vms.remove("macos27-base");
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
      expect(
        calls.filter((call) => call.args.includes("suspend")).map((call) => call.args.at(-1)),
      ).toEqual(["local:macos27-base"]);
      expect(yield* registered("macos27-base")).toBe(false);
      expect(JSON.parse(yield* fs.readFileString(adoptedFile))).toEqual([]);
      const after = yield* vms.list;
      expect(after.machines.map((machine) => machine.name)).toEqual(["native-tile"]);
      expect(after.external).toContainEqual({ name: "macos27-base", status: "stopped" });
      // The guest keeps the token it booted with, so adopting it again reuses it.
      yield* vms.adopt("macos27-base");
      expect(
        JSON.parse(yield* fs.readFileString(path.join(records, "macos27-base.json"))).env_token,
      ).toBe(record.env_token);
    }),
  ),
);

it.effect("never deletes an adopted VM or loses it from both lists when calls race", () =>
  provide(
    Effect.gen(function* () {
      const { vms, calls, hold, fs, path, root } = yield* lumeHost();
      // A removal queued behind the adoption must see the VM as adopted, not as CCode's own.
      const adopting = yield* hold();
      const adoption = yield* vms.adopt("macos27-base").pipe(Effect.forkChild);
      yield* Deferred.await(adopting.entered);
      const removal = yield* vms
        .remove("macos27-base")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(adopting.release, undefined);
      yield* Fiber.join(adoption);
      yield* Fiber.join(removal);
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);

      // A refresh that read the host before a removal must not undo the removal's listing.
      yield* vms.adopt("macos27-base");
      const refreshing = yield* hold();
      const refresh = yield* vms.list.pipe(Effect.forkChild);
      yield* Deferred.await(refreshing.entered);
      yield* vms.remove("macos27-base");
      yield* Deferred.succeed(refreshing.release, undefined);
      yield* Fiber.join(refresh);
      expect((yield* vms.state).external).toContainEqual({
        name: "macos27-base",
        status: "stopped",
      });

      // Removals of two adopted VMs save the shared list at the same time.
      yield* vms.adopt("macos27-base");
      yield* vms.adopt("second-base");
      yield* Effect.all([vms.remove("macos27-base"), vms.remove("second-base")], {
        concurrency: 2,
      });
      const saved = path.join(root, "userdata", "virtual-machines", "adopted.json");
      expect(JSON.parse(yield* fs.readFileString(saved))).toEqual([]);
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
    }),
  ),
);

it.effect("deletes no VM while the list of adopted VMs cannot be read", () =>
  provide(
    Effect.gen(function* () {
      // Unreadable ownership must not make an adopted VM look like CCode's own.
      const { vms, calls } = yield* fixture({ status: "ready", adoptedRegistry: "{not json" });
      const refused = (effect: Effect.Effect<unknown, VirtualMachineError>) =>
        effect.pipe(
          Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "succeeded" }),
        );
      expect(yield* refused(vms.remove("native-tile"))).toBe("storage");
      expect(yield* refused(vms.adopt("macos27-base"))).toBe("storage");
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
      expect(calls.some((call) => call.args.includes("suspend"))).toBe(false);
    }),
  ),
);

it.effect("names the running VMs when a start hits Apple's two-guest limit", () =>
  provide(
    Effect.gen(function* () {
      const limit: ProcessRunner.ProcessRunOutput = {
        ...output("", 1),
        stderr:
          "The number of virtual machines exceeds the limit. The maximum supported number of active virtual machines has been reached.",
      };
      const { vms } = yield* fixture({
        resume: limit,
        lume: output(
          json([
            { name: "native-tile", status: "stopped", os: "macOS" },
            { name: "work", status: "running", os: "macOS" },
            { name: "nt-ci-7", status: "starting", os: "macOS" },
            { name: "old", status: "suspended", os: "macOS" },
          ]),
        ),
      });
      const error = yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.flip);
      expect(error).toMatchObject({ failure: "vm-limit", runningMachines: ["work", "nt-ci-7"] });
      expect(error.message).toContain("these are running: work, nt-ci-7");
      // The names travel to clients, so they survive the RPC error encoding.
      expect(decodeVmError(encodeVmError(error)).runningMachines).toEqual(["work", "nt-ci-7"]);
      expect((yield* vms.state).sessions).toEqual([]);

      const unreadable = yield* fixture({ resume: limit, lume: output("", 1) });
      const plain = yield* unreadable.vms.open({ name: "native-tile", threadId }).pipe(Effect.flip);
      expect(plain).toMatchObject({ failure: "vm-limit" });
      expect(plain.runningMachines).toBeUndefined();
    }),
  ),
);

const lumeRefusal: ProcessRunner.ProcessRunOutput = {
  ...output("", 1),
  stderr: "Error: lume API 401: Missing or wrong API token",
};

it.effect("reports a Lume 401 before changing anything, until Lume accepts Cua again", () =>
  provide(
    Effect.gen(function* () {
      let info = output("{}");
      const { vms, calls } = yield* fixture({
        info: () => info,
        resume: lumeRefusal,
        power: lumeRefusal,
        lume: output(
          json([
            {
              name: "outside",
              status: "stopped",
              os: "macOS",
              cpuCount: 4,
              memorySize: 8 * 1024 ** 3,
            },
          ]),
        ),
      });
      const ran = (...args: ReadonlyArray<string>) =>
        calls.some((call) => args.some((arg) => call.args.includes(arg)));
      yield* vms.list;
      // Healthy listings do not pay for the check.
      expect(ran("info")).toBe(false);

      info = lumeRefusal;
      const created = yield* vms.create({ name: "new-mac", cpu: 4, memoryGb: 8 }).pipe(Effect.flip);
      const opened = yield* vms.open({ name: "native-tile", threadId }).pipe(Effect.flip);
      const adopted = yield* vms.adopt("outside").pipe(Effect.flip);
      expect(ran("create", "fork", "clone")).toBe(false);
      expect((yield* vms.state).operations).toEqual([]);
      for (const error of [created, opened, adopted]) {
        // Clients without `lumeRefused` still need a `failure` they can decode.
        expect(decodeVmError(encodeVmError(error))).toMatchObject({
          failure: "local-service",
          lumeRefused: true,
        });
        expect(error.message).toContain("Ask the user to update Cua Spaces");
      }
      const removed = yield* vms.remove("native-tile").pipe(Effect.flip);
      expect(removed.lumeRefused).toBeUndefined();
      expect(removed.message).toContain("cua sandbox rm (exit 1). Cua reported a command failure.");

      expect((yield* vms.list).lumeRefused).toBe(true);
      // Neither a stopped Lume nor a failure on this Mac shows that Lume accepts Cua.
      for (const stderr of ["failed to connect to lume: connection refused", "Permission denied"]) {
        info = { ...output("", 1), stderr: `Error: ${stderr}` };
        expect((yield* vms.list).lumeRefused).toBe(true);
      }
      info = output("{}");
      yield* vms.sweepExpired;
      // Nobody is looking, so nothing was checked.
      expect((yield* vms.state).lumeRefused).toBe(true);
      yield* vms.subscribe;
      yield* vms.sweepExpired;
      expect((yield* vms.state).lumeRefused).toBeUndefined();
    }),
  ),
);

it.effect("reports a Lume 401 on the first VM once it exists, and clears the failure with it", () =>
  provide(
    Effect.gen(function* () {
      let info = lumeRefusal;
      let machines = "[]";
      const { vms } = yield* fixture({
        info: () => info,
        list: () => output(machines),
        create: Effect.sync(() => {
          machines = json([
            { name: "first-mac", status: "stopped", location: "local", runtime: "lume" },
          ]);
          return output("{}");
        }),
      });
      const subscription = yield* vms.subscribe;
      yield* vms.create({ name: "first-mac", cpu: 4, memoryGb: 8 });
      const failed = yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((state) => state.operations.some((entry) => entry.status === "failed")),
        Stream.runHead,
      );
      expect(Option.getOrThrow(failed)).toMatchObject({
        lumeRefused: true,
        machines: [{ name: "first-mac" }],
        operations: [{ name: "first-mac", lumeRefused: true }],
      });
      // Lume accepted the request; Cua itself then left the VM alone.
      info = {
        ...output("", 1),
        stderr:
          "Error: Lume has a VM named 'first-mac', but this Cua home has no record of creating it, so Cua leaves it alone; manage it with `lume` directly",
      };
      const cleared = yield* vms.list;
      expect(cleared.lumeRefused).toBeUndefined();
      expect(cleared.operations).toEqual([]);
      expect(cleared.machines).toHaveLength(1);
    }),
  ),
);

const inventoryHost = (name: string, details: Record<string, unknown> = {}) => ({
  name,
  status: "stopped",
  os: "macOS",
  locationName: "home",
  savedState: false,
  diskSize: { allocated: 12_000_000_000, total: 120_000_000_000 },
  machineIdentifier: `guest-${name}`,
  macAddress: "02:00:00:00:00:01",
  ...details,
});

const writeFixtureDisk = Effect.fn("writeFixtureDisk")(function* (
  { fs, path, root }: Pick<Effect.Success<ReturnType<typeof fixture>>, "fs" | "path" | "root">,
  name: string,
) {
  const dir = path.join(root, ".lume", name);
  yield* fs.makeDirectory(dir, { recursive: true });
  const disk = path.join(dir, "disk.img");
  yield* fs.writeFileString(disk, `guest data for ${name}`);
  return disk;
});

/** The identity that older versions saved for a disk while it had this device number. */
const olderIdentity = Effect.fn("olderIdentity")(function* (
  { fs, path, root, stat }: Effect.Success<ReturnType<typeof fixture>>,
  name: string,
  device: string,
) {
  const digest = yield* Digest.Digest;
  const disk = path.join(yield* fs.realPath(path.join(root, ".lume")), name, "disk.img");
  const info = yield* stat(disk);
  const parts = [
    disk,
    device,
    String(Option.getOrThrow(info.ino)),
    String(+Option.getOrThrow(info.birthtime)),
  ];
  return yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(parts.map((part) => `${part.length}:${part}`).join("")),
  );
});

it.effect(
  "copies a designated template or regular VM without changing its source, and protects templates from deletion",
  () =>
    provide(
      Effect.gen(function* () {
        const hosts = [
          inventoryHost("plain"),
          inventoryHost("reusable"),
          inventoryHost("running", { status: "running" }),
          inventoryHost("sleeping", { savedState: true }),
        ];
        const host = yield* fixture({
          machines: [],
          lume: (args) => (args[0] === "ls" ? output(json(hosts)) : output("{}")),
        });
        const { vms, fs, calls } = host;
        const disk = yield* writeFixtureDisk(host, "reusable");
        yield* writeFixtureDisk(host, "plain");
        yield* writeFixtureDisk(host, "running");
        yield* writeFixtureDisk(host, "sleeping");
        const state = yield* vms.list;
        const target = (name: string) => ({
          name,
          identity: state.inventory!.find((entry) => entry.name === name)!.identity!,
        });
        expect(state.external).toContainEqual({ name: "sleeping", status: "suspended" });
        expect(state.inventory).toContainEqual(
          expect.objectContaining({ name: "running", canDelete: false, canCopy: false }),
        );
        expect(state.inventory).toContainEqual(
          expect.objectContaining({
            name: "reusable",
            allocatedBytes: 12_000_000_000,
            template: false,
          }),
        );
        const create = { name: "copy", cpu: 4, memoryGb: 8 };
        expect(
          yield* vms
            .create({ ...create, source: { ...target("plain"), kind: "template" } })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "protected" });
        yield* vms.setPolicy({ ...target("reusable"), policy: "template" });
        expect(yield* vms.removeExternal(target("reusable")).pipe(Effect.flip)).toMatchObject({
          reason: "protected",
        });
        for (const [kind, source] of [
          ["template", "reusable"],
          ["clone", "plain"],
        ] as const) {
          const subscription = yield* vms.subscribe;
          yield* vms.create({
            ...create,
            name: `copy-${kind}`,
            source: { ...target(source), kind },
          });
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((next) => next.operations.length === 0),
            Stream.runHead,
          );
        }
        expect(
          calls
            .filter((entry) => entry.command === "lume" && entry.args[0] === "clone")
            .map((entry) => entry.args.slice(1, 3)),
        ).toEqual([
          ["reusable", "copy-template"],
          ["plain", "copy-clone"],
        ]);
        const pinned = target("reusable");
        yield* fs.rename(disk, `${disk}.template`);
        yield* writeFixtureDisk(host, pinned.name);
        const replacement = {
          name: pinned.name,
          identity: (yield* vms.list).inventory!.find((entry) => entry.name === pinned.name)!
            .identity!,
        };
        yield* vms.setPolicy({ ...replacement, policy: "temporary" });
        expect((yield* vms.state).policies).toContainEqual({
          ...pinned,
          policy: "template",
          issue: "unverified",
        });
        yield* fs.rename(disk, `${disk}.replacement`);
        yield* fs.rename(`${disk}.template`, disk);
        expect(yield* vms.removeExternal(pinned).pipe(Effect.flip)).toMatchObject({
          reason: "protected",
        });
        yield* vms.setPolicy({ ...replacement, policy: "keep" });
        yield* vms.setPolicy({ ...target("reusable"), policy: "keep" });
        expect(yield* fs.readFileString(disk)).toBe("guest data for reusable");
        expect(
          (yield* vms.list).inventory!.find((entry) => entry.name === "reusable")?.template,
        ).toBe(false);
        expect(
          yield* vms
            .create({ ...create, source: { ...target("reusable"), kind: "template" } })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "protected" });

        // A template saved by an older version, whose device number no longer matches.
        const outdated = { name: "reusable", identity: "f".repeat(64) };
        yield* fs.writeFileString(
          host.path.join(host.root, "userdata", "virtual-machines", "inventory-policy.json"),
          json([{ ...outdated, policy: "template" }]),
        );
        const restarted = (yield* host.restart).vms;
        const reusable = Effect.map(restarted.list, (next) =>
          next.inventory!.find((entry) => entry.name === "reusable"),
        );
        expect(yield* reusable).toMatchObject({ canSchedule: false, canDelete: false });
        for (const attempt of [
          restarted.setPolicy({ ...target("reusable"), policy: "temporary" }),
          restarted.removeExternal(target("reusable")),
        ])
          expect(yield* attempt.pipe(Effect.flip)).toMatchObject({ reason: "protected" });
        yield* restarted.setPolicy({ ...outdated, policy: "keep" });
        expect(yield* reusable).toMatchObject({ canSchedule: true, canDelete: true });
      }),
    ),
);

it.effect(
  "revalidates confirmed Lume cleanup against backing disks, name collisions, power, and backend errors",
  () =>
    provide(
      Effect.gen(function* () {
        let hosts = [inventoryHost("external")];
        let inventoryFails = false;
        let configuredHome = "~/.lume";
        let homeIsDefault = true;
        let blockCua = false;
        const enteredCua = yield* Deferred.make<void>();
        const releaseCua = yield* Deferred.make<void>();
        const host = yield* fixture({
          machines: [],
          lumeStorage: () =>
            homeIsDefault
              ? `VM Storage Locations:\n  - home: ${configuredHome} (default)\n`
              : `VM Storage Locations:\n  - home: ${configuredHome}\n  - other: /Volumes/other/lume (default)\n`,
          list: () =>
            blockCua
              ? Deferred.succeed(enteredCua, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCua)),
                  Effect.as(output("[]")),
                )
              : undefined,
          lume: (args) => {
            if (args[0] === "ls")
              return inventoryFails ? output("inventory unavailable", 1) : output(json(hosts));
            if (args[0] === "delete") hosts = [];
            return output("{}");
          },
        });
        const disk = yield* writeFixtureDisk(host, "external");
        const target = {
          name: "external",
          identity: (yield* host.vms.list).inventory![0]!.identity!,
        };
        const remove = host.vms.removeExternal(target);
        configuredHome = "/Volumes/secondary/lume";
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ reason: "inventory-changed" });
        expect((yield* host.vms.list).inventory?.[0]?.identity).toBeUndefined();
        homeIsDefault = false;
        configuredHome = "~/.lume\r";
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ reason: "inventory-changed" });
        expect((yield* host.vms.list).inventory?.[0]?.identity).toBeUndefined();
        homeIsDefault = true;
        configuredHome = "~/.lume\n  - decoy: /Volumes/secondary/lume";
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ reason: "inventory-changed" });
        expect((yield* host.vms.list).inventory?.[0]?.identity).toBeUndefined();
        configuredHome = "~/.lume";
        const before = host.calls.length;
        blockCua = true;
        const applying = yield* remove.pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(enteredCua);
        expect(host.calls.slice(before).some((entry) => entry.command === "lume")).toBe(false);
        hosts = [inventoryHost("external", { status: "running" })];
        blockCua = false;
        yield* Deferred.succeed(releaseCua, undefined);
        expect(yield* Fiber.join(applying)).toMatchObject({ reason: "protected" });
        hosts = [
          inventoryHost("external"),
          inventoryHost("EXTERNAL", { locationName: "other-store", os: "linux" }),
        ];
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ reason: "inventory-changed" });
        const ambiguous = yield* host.vms.list;
        expect(ambiguous.external).toEqual([{ name: "external", status: "ambiguous" }]);
        expect(ambiguous.inventory ?? []).toEqual([]);
        hosts = [inventoryHost("external")];
        yield* host.vms.setPolicy({ ...target, policy: "temporary" });
        inventoryFails = true;
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ reason: "command-failed" });
        const unavailable = yield* host.vms.list;
        expect(unavailable.policies).toContainEqual(
          expect.objectContaining({ ...target, policy: "temporary" }),
        );
        yield* host.vms.setPolicy({ ...target, policy: "keep" });
        expect((yield* host.vms.state).policies).toEqual([]);
        inventoryFails = false;
        yield* host.fs.rename(disk, `${disk}.previous`);
        yield* writeFixtureDisk(host, "external");
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ reason: "inventory-changed" });
        expect(host.calls.filter((entry) => entry.args[0] === "delete")).toEqual([]);
        yield* host.vms.removeExternal({
          ...target,
          identity: (yield* host.vms.list).inventory![0]!.identity!,
        });
        expect(host.calls.filter((entry) => entry.args[0] === "delete")).toMatchObject([
          {
            command: "lume",
            args: [
              "delete",
              "external",
              "--storage",
              yield* host.fs.realPath(host.path.join(host.root, ".lume")),
              "--force",
            ],
          },
        ]);
        expect((yield* host.vms.state).external).toEqual([]);
        expect(yield* host.fs.readFileString(`${disk}.previous`)).toBe("guest data for external");
      }),
    ),
);

it.effect(
  "resumes opted-in cleanup after restart while keeping rescued, running, and RPC-held VMs",
  () =>
    provide(
      Effect.gen(function* () {
        // Fixture filesystem timestamps come from the host, while retention uses the test clock.
        yield* TestClock.setTime(Date.UTC(2100, 0, 1));
        let hosts = ["temporary", "rescued", "in-use", "active-ci", "ordinary", "older"].map(
          (name) => inventoryHost(name),
        );
        let registered = false;
        const host = yield* fixture({
          device: () => 1n,
          list: () =>
            output(
              json(
                registered
                  ? [{ name: "in-use", status: "stopped", runtime: "lume", location: "local" }]
                  : [],
              ),
            ),
          lume: (args) => {
            if (args[0] === "ls") return output(json(hosts));
            if (args[0] === "delete") hosts = hosts.filter((entry) => entry.name !== args[1]);
            return output("{}");
          },
        });
        for (const entry of hosts) yield* writeFixtureDisk(host, entry.name);
        const { inventory } = yield* host.vms.list;
        for (const name of ["temporary", "rescued", "in-use", "active-ci", "older"]) {
          yield* host.vms.setPolicy({
            name,
            identity: inventory!.find((entry) => entry.name === name)!.identity!,
            policy: "temporary",
          });
        }
        const rescue = inventory!.find((entry) => entry.name === "rescued")!;
        yield* host.vms.setPolicy({
          name: rescue.name,
          identity: rescue.identity!,
          policy: "keep",
        });
        const scheduled = (yield* host.vms.state).inventory!.find(
          (entry) => entry.name === "temporary",
        )!;
        expect(scheduled.cleanupAfter).toBe(
          (yield* Clock.currentTimeMillis) + VIRTUAL_MACHINE_RETENTION_DAYS * 86_400_000,
        );
        registered = true;
        yield* host.close;
        // An older version's schedule may have been shown as unverified, with a promise to keep it.
        const registry = host.path.join(
          host.root,
          "userdata",
          "virtual-machines",
          "inventory-policy.json",
        );
        const identity = yield* olderIdentity(host, "older", "1");
        yield* host.fs.writeFileString(
          registry,
          json(
            decodeLegacyPolicies(yield* host.fs.readFileString(registry)).map((entry) =>
              entry.name === "older" ? { ...entry, identity } : entry,
            ),
          ),
        );
        yield* TestClock.setTime(scheduled.cleanupAfter!);
        const { vms } = yield* host.restart;
        const saved = yield* host.fs.readFileString(registry);
        const removal = { name: "older", identity, policy: "keep", filesMissing: true } as const;
        expect(yield* vms.setPolicy(removal).pipe(Effect.flip)).toMatchObject({
          reason: "inventory-changed",
        });
        expect(yield* host.fs.readFileString(registry)).toBe(saved);
        yield* vms.open({ name: "in-use", threadId });
        hosts = hosts.map((entry) =>
          entry.name === "active-ci" ? { ...entry, status: "running" } : entry,
        );
        const cleanupCalls = () =>
          host.calls.filter((entry) => entry.command === "lume" && entry.args[0] === "delete");
        yield* vms.sweepExpired;
        expect(cleanupCalls()).toEqual([]);
        yield* TestClock.adjust("30 minutes");
        yield* vms.sweepExpired;
        yield* vms.sweepExpired;
        expect(cleanupCalls().map((entry) => entry.args[1])).toEqual(["temporary"]);
        expect(
          host.calls.some((entry) => entry.command === "cua" && entry.args.includes("rm")),
        ).toBe(false);
        expect((yield* vms.list).inventory!.map((entry) => entry.name)).toEqual([
          "rescued",
          "in-use",
          "active-ci",
          "ordinary",
          "older",
        ]);
        expect((yield* vms.state).policies!.some((entry) => entry.name === "older")).toBe(false);
      }),
    ),
);

const clonedAt = DateTime.toDateUtc(DateTime.makeUnsafe(0));
const temporaryHost = Effect.fn("vm.temporaryHost")(function* (
  view?: NonNullable<Parameters<typeof fixture>[0]>["view"],
) {
  yield* TestClock.setTime(Date.UTC(2100, 0, 1));
  const machines = new Map([["base", "stopped"]]);
  const job = { result: "T3JOB exited 0" };
  const lume: {
    listing?: ProcessRunner.ProcessRunOutput;
    info?: ProcessRunner.ProcessRunOutput;
    device: bigint;
    birthtime?: Date;
  } = { device: 1n };
  let createDisk: (name: string) => Effect.Effect<void> = () => Effect.void;
  const host = yield* fixture({
    ...(view ? { view } : {}),
    device: () => lume.device,
    birthtime: () => lume.birthtime,
    info: () => lume.info ?? output("{}"),
    fork: (name) => createDisk(name),
    exec: (script) =>
      output(
        json({
          stdout: script.includes("T3JOB") ? `${job.result}\n/log` : "/log",
          stderr: "",
          returncode: 0,
        }),
      ),
    powerChanged: (name, action) => {
      if (action === "rm") machines.delete(name);
      else machines.set(name, action === "resume" ? "running" : "saved");
    },
    list: () =>
      output(
        json(
          [...machines].map(([name, power]) => ({
            name,
            status: power === "running" ? "ready" : "stopped",
            location: "local",
            runtime: "lume",
          })),
        ),
      ),
    lume: () =>
      lume.listing ??
      output(
        json(
          [...machines].map(([name, power]) =>
            inventoryHost(name, {
              status: power === "running" ? "running" : "stopped",
              savedState: power === "saved",
              cpuCount: 4,
              memorySize: 8 * 1024 ** 3,
            }),
          ),
        ),
      ),
  });
  const records = host.path.join(host.root, "userdata", "virtual-machines", "cua");
  yield* host.fs.makeDirectory(records);
  const registration = (name: string) => host.path.join(records, `${name}.json`);
  createDisk = (name) =>
    Effect.gen(function* () {
      yield* writeFixtureDisk(host, name);
      yield* host.fs.writeFileString(
        registration(name),
        json({ name, runtime_type: "lume", created_at: "2100-01-01T00:00:00Z" }),
      );
      machines.set(name, "stopped");
    }).pipe(Effect.orDie);
  yield* createDisk("base");
  const input = { threadId, from: "base", cpu: 4, memoryGb: 8 };
  const provision = Effect.fn("vm.provision")(function* (
    name: string,
    owner = threadId,
    clean = false,
  ) {
    const subscription = yield* host.vms.subscribe;
    yield* host.vms.create({
      ...input,
      name,
      threadId: owner,
      ...(clean ? { mode: "clean" as const } : {}),
    });
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.dropUntil((next) =>
        next.operations.some((op) => op.name === name && op.status === "creating"),
      ),
      Stream.filter(
        (next) => !next.operations.some((op) => op.name === name && op.status === "creating"),
      ),
      Stream.runHead,
    );
    const state = yield* host.vms.state;
    expect(state.operations).toEqual([]);
    return state.policies!.find((entry) => entry.name === name)!;
  });
  return {
    ...host,
    machines,
    lume,
    registration,
    provision,
    input,
    job,
    removals: () =>
      host.calls.filter((call) => call.args.includes("rm")).map((call) => call.args[6]),
  };
});

it.effect(
  "offers only this thread's matching temporary copy and bounds clean or isolated copies",
  () =>
    provide(
      Effect.gen(function* () {
        const host = yield* temporaryHost();
        const { vms, input, provision, machines } = host;
        const first = yield* provision("one");
        const registry = host.path.join(
          host.root,
          "userdata",
          "virtual-machines",
          "inventory-policy.json",
        );
        const legacy = decodeLegacyPolicies(yield* host.fs.readFileString(registry));
        expect(legacy[0]?.cleanupAfter).toBeUndefined();
        expect(first.cleanupAfter).toBeDefined();
        const offer = yield* vms.create({ ...input, name: "again" }).pipe(Effect.flip);
        expect(offer).toMatchObject({
          reason: "reuse-available",
          reusable: { name: "one", identity: first.identity },
        });
        expect(host.calls.filter((call) => call.args.includes("fork"))).toHaveLength(1);
        expect(
          yield* vms.open({ name: "one", threadId: otherThread }).pipe(Effect.flip),
        ).toMatchObject({ reason: "protected" });
        expect(
          yield* vms.remove("one", { forThread: otherThread }).pipe(Effect.flip),
        ).toMatchObject({
          reason: "protected",
        });
        expect(yield* vms.create({ ...input, name: "one" }).pipe(Effect.flip)).toMatchObject({
          reason: "reuse-available",
        });
        expect((yield* vms.list).inventory?.find((entry) => entry.name === "one")?.canCopy).toBe(
          false,
        );
        yield* provision("other", otherThread);
        yield* provision("clean", threadId, true);
        machines.set("one", "running");
        machines.set("clean", "saved");
        yield* provision("last");
        yield* vms.setPolicy({ ...first, policy: "keep" });
        expect(
          yield* vms
            .open({ name: "one", threadId, reuseIdentity: offer.reusable!.reuseIdentity })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "inventory-changed" });
        yield* vms.setPolicy({
          ...(yield* vms.state).policies!.find((entry) => entry.name === "last")!,
          policy: "template",
        });
        machines.set("one", "stopped");
        yield* provision("new");
        yield* provision("extra", threadId, true);
        expect(
          yield* vms.create({ ...input, name: "over", mode: "clean" }).pipe(Effect.flip),
        ).toMatchObject({ reason: "temporary-limit" });
        yield* host.close;
        yield* TestClock.adjust("25 hours");
        const restarted = yield* host.restart;
        yield* restarted.vms.sweepExpired;
        expect(host.removals()).toEqual([]);
        yield* restarted.vms.list;
        const expiresAt = (yield* Clock.currentTimeMillis) + 60 * 60_000;
        expect(yield* restarted.vms.reserve("other", threadId, expiresAt)).toBe(false);
        expect(yield* restarted.vms.reserve("new", threadId, expiresAt)).toBe(true);
        yield* TestClock.adjust("30 minutes");
        yield* restarted.vms.sweepExpired;
        expect(host.removals().toSorted()).toEqual(["local:extra", "local:other"]);
        yield* TestClock.adjust("30 minutes");
        yield* restarted.vms.sweepExpired;
        expect(host.removals().toSorted()).toEqual(["local:extra", "local:new", "local:other"]);
        expect([...machines.keys()]).toEqual(["base", "one", "clean", "last"]);
      }),
    ),
);

it.effect(
  "expires only the owner's unchanged release and protects background jobs across restart",
  () =>
    provide(
      Effect.gen(function* () {
        const host = yield* temporaryHost();
        const { vms, provision, input } = host;
        const released = yield* provision("released");
        yield* vms.open({ name: "released", threadId });
        expect(
          yield* vms
            .stop("released", { forThread: threadId, releaseIdentity: "a".repeat(64) })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "protected" });
        yield* vms.stop("released", { forThread: threadId, releaseIdentity: released.identity });
        const offer = yield* vms.create({ ...input, name: "again" }).pipe(Effect.flip);
        expect(offer).toMatchObject({ reason: "reuse-available", reusable: { name: "released" } });
        expect(
          yield* vms.open({ name: "released", threadId, renew: true }).pipe(Effect.flip),
        ).toMatchObject({ reason: "not-open" });
        expect(host.machines.get("released")).toBe("saved");
        const reuse = vms.open({
          name: "released",
          threadId,
          reuseIdentity: offer.reusable!.reuseIdentity,
        });
        // A refused start keeps the release, so the same offer works once Lume accepts Cua.
        host.lume.info = lumeRefusal;
        expect(yield* reuse.pipe(Effect.flip)).toMatchObject({ lumeRefused: true });
        host.lume.info = output("{}");
        yield* reuse;
        yield* vms.stop("released", { forThread: threadId });
        const nextOffer = yield* vms.create({ ...input, name: "again" }).pipe(Effect.flip);
        expect(nextOffer.reusable?.identity).toBe(released.identity);
        expect(nextOffer.reusable?.reuseIdentity).not.toBe(offer.reusable!.reuseIdentity);
        expect(yield* reuse.pipe(Effect.flip)).toMatchObject({ reason: "inventory-changed" });
        expect(host.machines.get("released")).toBe("saved");
        const busy = yield* provision("busy", threadId, true);
        yield* vms.open({ name: "busy", threadId });
        const job = yield* vms.exec(threadId, { name: "busy", command: "build", background: true });
        expect(job).toHaveProperty("jobId");
        if (!("jobId" in job)) return;
        expect(
          yield* vms
            .stop("busy", { forThread: threadId, releaseIdentity: busy.identity })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "protected" });
        expect(yield* vms.stop("busy", { forThread: threadId }).pipe(Effect.flip)).toMatchObject({
          operation: "release",
          reason: "protected",
        });
        expect(host.machines.get("busy")).toBe("running");
        expect((yield* vms.state).sessions).toContainEqual({ name: "busy", threadId });
        yield* vms.stop("busy", { forThread: threadId, preserve: true });
        expect(yield* vms.remove("busy", { forThread: threadId }).pipe(Effect.flip)).toMatchObject({
          reason: "protected",
        });
        yield* provision("changed", threadId, true);
        yield* vms.open({ name: "changed", threadId });
        yield* vms.stop("changed", { forThread: threadId });
        yield* host.fs.writeFileString(
          host.path.join(host.root, ".lume", "changed", "state.bin"),
          "different suspension",
        );
        expect(yield* vms.open({ name: "changed", threadId }).pipe(Effect.flip)).toMatchObject({
          reason: "inventory-changed",
        });
        yield* provision("panel", threadId, true);
        yield* vms.open({ name: "panel", threadId });
        yield* vms.stop("panel");
        yield* host.close;
        yield* TestClock.adjust("25 hours");
        const restarted = yield* host.restart;
        yield* restarted.vms.sweepExpired;
        yield* TestClock.adjust("30 minutes");
        yield* restarted.vms.sweepExpired;
        expect(host.removals()).toEqual(["local:released"]);
        yield* restarted.vms.open({ name: "busy", threadId });
        host.job.result = "T3JOB exited 143";
        yield* restarted.vms.job(threadId, { name: "busy", jobId: job.jobId, stop: true });
        yield* restarted.vms.stop("busy", { forThread: threadId });
        yield* restarted.close;
        yield* TestClock.adjust("25 hours");
        const next = yield* host.restart;
        yield* next.vms.sweepExpired;
        yield* TestClock.adjust("30 minutes");
        yield* next.vms.sweepExpired;
        expect(host.removals()).toEqual(["local:released", "local:busy"]);
      }),
    ),
);

it.effect("protects lost jobs, untracked disk writes, and retained or legacy copies", () =>
  provide(
    Effect.gen(function* () {
      const host = yield* temporaryHost();
      const { vms, provision, machines, fs, path, root } = host;
      yield* provision("edited");
      yield* fs.writeFileString(
        path.join(root, ".lume", "edited", "disk.img"),
        "new data outside CCode",
      );
      yield* provision("succeeded");
      yield* fs.rename(path.join(root, ".lume", "base"), path.join(root, ".lume", "previous-base"));
      yield* writeFixtureDisk(host, "base");
      yield* provision("lost");
      for (const name of ["lost", "succeeded"]) {
        yield* vms.open({ name, threadId });
        const started = yield* vms.exec(threadId, { name, command: "build", background: true });
        expect(started).toHaveProperty("jobId");
        if (!("jobId" in started)) return;
        host.job.result = name === "lost" ? "T3JOB lost" : "T3JOB exited 0";
        yield* vms.job(threadId, { name, jobId: started.jobId });
        if (name === "lost") {
          expect(yield* vms.stop(name, { forThread: threadId }).pipe(Effect.flip)).toMatchObject({
            operation: "release",
          });
          yield* vms.stop(name);
        } else yield* vms.stop(name, { forThread: threadId });
      }
      yield* provision("closed", threadId, true);
      yield* vms.open({ name: "closed", threadId });
      machines.set("closed", "stopped");
      expect(
        yield* vms.open({ name: "closed", threadId, renew: true }).pipe(Effect.flip),
      ).toMatchObject({ reason: "not-open" });
      yield* vms.close({ name: "closed", threadId });
      machines.set("base", "saved");
      expect(
        yield* vms.create({ ...host.input, name: "unsuitable" }).pipe(Effect.flip),
      ).toMatchObject({
        operation: "clone-saved-state",
      });
      for (const name of ["retained", "legacy"]) {
        const subscription = yield* vms.subscribe;
        yield* vms.create({
          name,
          from: "base",
          cpu: 4,
          memoryGb: 8,
          ...(name === "retained" ? { threadId, mode: "keep" as const } : {}),
        });
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.dropUntil((state) => state.operations.some((op) => op.name === name)),
          Stream.filter((state) => state.operations.length === 0),
          Stream.runHead,
        );
        expect(machines.has(name)).toBe(true);
        expect((yield* vms.state).policies?.some((entry) => entry.name === name)).toBe(false);
      }
      yield* host.close;
      yield* TestClock.adjust("25 hours");
      const restarted = yield* host.restart;
      yield* restarted.vms.sweepExpired;
      yield* TestClock.adjust("30 minutes");
      yield* restarted.vms.sweepExpired;
      expect(host.removals()).toEqual(["local:succeeded"]);
    }),
  ),
);

it.effect(
  "never sweeps a replaced disk, an ambiguous registration, or a guest opening concurrently",
  () =>
    provide(
      Effect.gen(function* () {
        const starting = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const host = yield* temporaryHost(() =>
          Deferred.succeed(starting, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as(ticket("/viewer/#ticket=t")),
          ),
        );
        const { provision, fs, path, root, machines } = host;
        // The replacement disk then differs from the saved one only in its inode.
        host.lume.birthtime = clonedAt;
        for (const name of ["disk", "record", "ambiguous", "opening"])
          yield* provision(name, threadId, true);
        yield* host.close;
        yield* TestClock.adjust("25 hours");
        const { vms } = yield* host.restart;
        yield* vms.sweepExpired;
        yield* fs.rename(path.join(root, ".lume", "disk"), path.join(root, ".lume", "original"));
        yield* writeFixtureDisk(host, "disk");
        yield* fs.writeFileString(
          host.registration("record"),
          json({ name: "record", runtime_type: "lume", created_at: "replacement" }),
        );
        machines.set("AMBIGUOUS", "stopped");
        expect(yield* vms.remove("disk", { forThread: threadId }).pipe(Effect.flip)).toMatchObject({
          reason: "inventory-changed",
        });
        const opening = yield* vms.open({ name: "opening", threadId }).pipe(Effect.forkChild);
        yield* Deferred.await(starting);
        const sweep = yield* vms.sweepExpired.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(opening);
        yield* Fiber.join(sweep);
        yield* TestClock.adjust("30 minutes");
        yield* vms.sweepExpired;
        expect(host.removals()).toEqual([]);
        const stale = (yield* vms.list).policies!.find((entry) => entry.name === "disk")!;
        expect(stale.issue).toBe("unverified");
        expect((yield* vms.state).inventory?.find((entry) => entry.name === "disk")?.canCopy).toBe(
          false,
        );
        expect(
          yield* vms.create({ ...host.input, name: "over", mode: "clean" }).pipe(Effect.flip),
        ).toMatchObject({ reason: "temporary-limit" });
        yield* vms.setPolicy({ ...stale, policy: "keep" });
        expect((yield* vms.state).policies).not.toContainEqual(stale);
        expect((yield* vms.state).inventory?.find((entry) => entry.name === "disk")?.canCopy).toBe(
          true,
        );
        expect(
          host.calls.some((call) => call.command === "lume" && call.args[0] === "delete"),
        ).toBe(false);
      }),
    ),
);

it.effect(
  "frees a deleted copy's slot and clears its record without running a delete command",
  () =>
    provide(
      Effect.gen(function* () {
        const host = yield* temporaryHost();
        const { vms, provision, machines, fs, path, root } = host;
        const names = ["deleted", "renamed", "third", "fourth"];
        for (const name of names) yield* provision(name, threadId, true);
        const over = { ...host.input, name: "over", mode: "clean" as const };
        const full = yield* vms.create(over).pipe(Effect.flip);
        expect(full).toMatchObject({ reason: "temporary-limit", temporaryMachines: names });
        expect(full.message).toContain(names.join(", "));

        const store = path.join(root, ".lume");
        yield* fs.remove(path.join(store, "deleted"), { recursive: true });
        yield* fs.rename(path.join(store, "renamed"), path.join(store, "elsewhere"));
        for (const name of ["deleted", "renamed"]) machines.delete(name);
        machines.set("elsewhere", "stopped");
        yield* provision("over", threadId, true);
        const saved = Effect.map(vms.state, (state) => state.policies!.map((entry) => entry.name));
        const everyRecord = [...names, "over"];

        // Refused, truncated and incomplete listings prove nothing.
        for (const listing of [output("", 1), output('[{"name":'), output(json([{}]))]) {
          host.lume.listing = listing;
          expect((yield* vms.list).policies!.some((entry) => entry.issue)).toBe(false);
          yield* vms.sweepExpired;
          yield* TestClock.adjust("5 minutes");
          yield* vms.sweepExpired;
          expect(yield* saved).toEqual(everyRecord);
        }
        delete host.lume.listing;

        expect((yield* vms.list).policies!.map((entry) => entry.issue)).toEqual([
          "gone",
          "not-found",
          undefined,
          undefined,
          undefined,
        ]);
        yield* vms.sweepExpired;
        expect(yield* saved).toEqual(everyRecord);
        yield* TestClock.adjust("5 minutes");
        yield* vms.sweepExpired;
        expect(yield* saved).toEqual(everyRecord.slice(1));
        expect(yield* fs.exists(host.registration("deleted"))).toBe(false);
        expect(yield* fs.exists(host.registration("renamed"))).toBe(true);
        const renamed = (yield* vms.state).policies!.find((entry) => entry.name === "renamed")!;
        yield* vms.setPolicy({ name: "renamed", identity: renamed.identity, policy: "keep" });
        expect(yield* saved).toEqual(["third", "fourth", "over"]);
        expect(yield* fs.exists(host.registration("renamed"))).toBe(false);
        expect(yield* fs.exists(path.join(store, "elsewhere", "disk.img"))).toBe(true);
        expect(host.removals()).toEqual([]);
        expect(host.calls.some((call) => call.args[0] === "delete")).toBe(false);
      }),
    ),
);

it.effect("recognizes a copy after its device number changes and never deletes on doubt", () =>
  provide(
    Effect.gen(function* () {
      const host = yield* temporaryHost();
      const { fs, path, root } = host;
      const copy = yield* host.provision("copy");
      yield* host.close;
      host.lume.device = 2n;
      const current = yield* host.restart;
      expect(
        yield* current.vms.create({ ...host.input, name: "again" }).pipe(Effect.flip),
      ).toMatchObject({ reason: "reuse-available", reusable: { identity: copy.identity } });
      yield* current.close;

      const registry = path.join(root, "userdata", "virtual-machines", "inventory-policy.json");
      const contents = yield* fs.readFileString(registry);
      const disk = path.join(yield* fs.realPath(path.join(root, ".lume")), "copy", "disk.img");
      /** Restarts from the record an older version saved while the disk had this device number. */
      const restartFrom = Effect.fn("restartFrom")(function* (device: string) {
        const identity = yield* olderIdentity(host, "copy", device);
        yield* fs.writeFileString(
          registry,
          contents.replaceAll(copy.identity, identity).replace(/"stableIdentity":true,?/, ""),
        );
        return { identity, ...(yield* host.restart) };
      });

      const updated = yield* restartFrom("2");
      expect((yield* updated.vms.list).policies).toMatchObject([
        { name: "copy", identity: copy.identity },
      ]);
      // The release was saved under the old identity, so it no longer authorizes a deletion.
      yield* TestClock.adjust("25 hours");
      yield* updated.vms.sweepExpired;
      yield* TestClock.adjust("30 minutes");
      yield* updated.vms.sweepExpired;
      expect(host.removals()).toEqual([]);
      yield* updated.close;

      const outdated = yield* restartFrom("1");
      const { vms, identity } = outdated;
      expect((yield* vms.list).policies).toMatchObject([
        { name: "copy", identity, issue: "unverified" },
      ]);
      yield* fs.remove(path.dirname(disk), { recursive: true });
      host.machines.delete("copy");
      expect((yield* vms.list).policies).toMatchObject([{ identity, issue: "not-found" }]);
      yield* vms.sweepExpired;
      yield* TestClock.adjust("5 minutes");
      yield* vms.sweepExpired;
      expect((yield* vms.state).policies).toHaveLength(1);
      const removal = { name: "copy", identity, policy: "keep", filesMissing: true } as const;
      host.lume.listing = output("", 1);
      expect(yield* vms.setPolicy(removal).pipe(Effect.flip)).toMatchObject({
        reason: "inventory-changed",
      });
      delete host.lume.listing;
      yield* vms.configure(false);
      expect(yield* vms.setPolicy(removal).pipe(Effect.flip)).toMatchObject({ reason: "disabled" });
      expect((yield* vms.state).policies).toHaveLength(1);
      expect(yield* fs.exists(host.registration("copy"))).toBe(true);
      yield* vms.configure(true);
      yield* vms.setPolicy(removal);
      expect((yield* vms.state).policies).toEqual([]);
      expect(yield* fs.exists(host.registration("copy"))).toBe(false);
      expect(host.removals()).toEqual([]);
    }),
  ),
);

it.effect("protects a managed template name until its saved designation is cleared", () =>
  provide(
    Effect.gen(function* () {
      let lumeVm = inventoryHost("base");
      const host = yield* fixture({
        machines: ["base"],
        lume: () => output(json([lumeVm])),
      });
      const disk = yield* writeFixtureDisk(host, "base");
      const { inventory } = yield* host.vms.list;
      const identity = inventory![0]!.identity!;
      expect(
        yield* host.vms
          .setPolicy({ name: "base", identity, policy: "temporary" })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "protected" });
      yield* host.vms.setPolicy({
        name: "base",
        identity,
        policy: "template",
      });
      lumeVm = inventoryHost("base", {
        machineIdentifier: "changed",
        macAddress: "02:00:00:00:00:02",
      });
      expect((yield* host.vms.list).inventory![0]).toMatchObject({ identity, template: true });
      expect(yield* host.vms.remove("base").pipe(Effect.flip)).toMatchObject({
        reason: "protected",
      });
      yield* host.fs.rename(disk, `${disk}.old`);
      yield* writeFixtureDisk(host, "base");
      expect(yield* host.vms.remove("base").pipe(Effect.flip)).toMatchObject({
        reason: "protected",
      });
      expect(host.calls.some((call) => call.args.includes("rm"))).toBe(false);
      yield* host.vms.setPolicy({ name: "base", identity, policy: "keep" });
      yield* host.vms.remove("base");
      expect(host.calls.filter((call) => call.args.includes("rm"))).toHaveLength(1);
      expect(yield* host.fs.readFileString(`${disk}.old`)).toBe("guest data for base");
    }),
  ),
);

it.effect.each(["process", "Foundation"] as const)(
  "protects same-named disks when the %s home points to a different Lume store",
  (changedHome) =>
    provide(
      Effect.gen(function* () {
        let processHome: string | undefined;
        let foundationHome: string | undefined;
        const host = yield* fixture({
          machines: [],
          homeDirectory: (accountHome) => processHome ?? accountHome,
          foundationHome: (accountHome) => foundationHome ?? accountHome,
          lume: output(json([inventoryHost("review")])),
        });
        const original = yield* writeFixtureDisk(host, "review");
        const { inventory } = yield* host.vms.list;
        const target = { name: "review", identity: inventory![0]!.identity! };
        const newHome = host.path.join(host.root, "overridden-home");
        if (changedHome === "process") processHome = newHome;
        else foundationHome = newHome;
        const other = yield* writeFixtureDisk({ ...host, root: newHome }, "review");
        yield* host.fs.writeFileString(other, "different guest with the same name");
        const { vms } = yield* host.restart;
        expect((yield* vms.list).inventory?.[0]?.identity).toBeUndefined();
        expect(yield* vms.removeExternal(target).pipe(Effect.flip)).toMatchObject({
          reason: "inventory-changed",
        });
        expect(
          host.calls.some((call) => call.command === "lume" && call.args[0] === "delete"),
        ).toBe(false);
        expect(yield* host.fs.readFileString(original)).toBe("guest data for review");
        expect(yield* host.fs.readFileString(other)).toBe("different guest with the same name");
      }),
    ),
);
