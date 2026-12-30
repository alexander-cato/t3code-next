import { expect, it } from "@effect/vitest";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VirtualMachineError } from "@t3tools/contracts/virtualMachine";

const threadId = ThreadId.make("vm-mcp-test");
const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("vm-test-environment"),
  requestNamespace: "vm-mcp-session",
  thread: {
    threadId,
    providerSessionId: "vm-mcp-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["device"]),
  issuedAt: 0,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "vm-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "vm-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
// VM tools register only on Apple silicon hosts.
const appleSilicon = Layer.mergeAll(
  Layer.succeed(HostProcess.Platform, "darwin"),
  Layer.succeed(HostProcess.Architecture, "arm64"),
);
const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-vm-toolkit-test-",
  name: "mcp-vm-toolkit",
  settings: { enableAgentDeviceAccess: true },
});
// VMs are driven through the device tools and the VM-specific tools together.
const layerWithVirtualMachines = (
  guestReplies: Partial<VirtualMachineService.VirtualMachineService["Service"]>,
  discovery?: Array<string>,
  duringDeviceClose: Effect.Effect<void> = Effect.void,
) =>
  Layer.mergeAll(
    McpHttpServer.layerVmToolkit,
    McpHttpServer.layerDeviceToolkit,
    McpHttpServer.layerResourceToolkit,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(appleSilicon),
    Layer.provideMerge(
      Layer.effect(
        VirtualMachineService.VirtualMachineService,
        Effect.map(VirtualMachineService.VirtualMachineService, (real) =>
          VirtualMachineService.VirtualMachineService.of({ ...real, ...guestReplies }),
        ),
      ),
    ),
    Layer.provide(
      Layer.effect(
        DeviceService.DeviceService,
        Effect.map(DeviceService.DeviceService, (real) =>
          DeviceService.DeviceService.of({
            ...real,
            close: (input, options) =>
              Effect.andThen(duringDeviceClose, real.close(input, options)),
            list: Effect.andThen(
              Effect.sync(() => discovery?.push("list")),
              real.list,
            ),
          }),
        ),
      ).pipe(
        Layer.provide(
          DeviceService.layer.pipe(
            Layer.provide(NetService.layer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
      ),
    ),
    Layer.provideMerge(layerSupport),
  );
const vmState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  machines: [{ name: "native-tile", status: "ready" }],
  sessions: [{ name: "native-tile", threadId }],
  operations: [],
};
const guest = {
  macos: "26.5.2",
  cpu: 4,
  memoryGb: 8,
  diskFreeGb: 117,
  user: "lume",
  xcode: null,
  swift: "Swift 6.3.3",
  homebrew: false,
  sipEnabled: false,
  passwordlessSudo: false,
};
const hostInventory = {
  runningLimit: 2,
  machines: [
    { name: "native-tile", status: "running", cpu: 4, memoryGb: 8, managed: true },
    { name: "ci-base", status: "stopped", cpu: 12, memoryGb: 16, managed: false },
  ],
};
const encodeResult = Schema.encodeEffect(Schema.toCodecJson(McpSchema.CallToolResult));
const decodeGuestResult = Schema.decodeUnknownSync(McpSchema.CallToolResult);
const decodeGuestTools = Schema.decodeUnknownSync(Schema.Array(McpSchema.Tool));
const wireContent = [
  { type: "text", text: "mouse moved" },
  { type: "image", data: "AQID", mimeType: "image/png" },
  {
    type: "resource",
    resource: { uri: "guest:///result", text: "guest resource", mimeType: "text/plain" },
  },
  {
    type: "resource",
    resource: { uri: "guest:///binary", blob: "BAUG", mimeType: "application/octet-stream" },
  },
];

it.effect(
  "reserves a compatible running VM and protects it across the device and guest tools",
  () => {
    const other = ThreadId.make("other");
    const state = {
      ...vmState,
      machines: [
        { name: "cold", status: "stopped" },
        { name: "busy", status: "running" },
        { name: "warm", status: "ready" },
      ],
      sessions: [{ name: "busy", threadId: other }],
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const claim = yield* server.callTool({
        name: "t3_resource",
        arguments: { action: "reserve", kind: "vm", targets: ["cold", "busy", "warm"] },
      });
      expect(claim.structuredContent).toMatchObject({ status: "reserved", target: "warm" });
      state.sessions.push({ name: "warm", threadId: other });
      for (const request of [
        { name: "device_open", arguments: { virtualMachine: "warm" } },
        { name: "device_screenshot", arguments: { virtualMachine: "warm" } },
        { name: "device_screenshot", arguments: {} },
        { name: "vm_control", arguments: { name: "warm", tool: "click", arguments: {} } },
        { name: "vm_delete", arguments: { name: "warm" } },
      ]) {
        const result = yield* server.callTool(request).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...invocation,
            thread: { ...invocation.thread!, threadId: other },
          }),
        );
        expect(result.isError).toBe(true);
        expect(result.content).toContainEqual(
          expect.objectContaining({ text: expect.stringContaining("reserved") }),
        );
      }
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...invocation,
        capabilities: new Set<McpInvocationContext.McpCapability>(["device", "orchestration"]),
      }),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(
        layerWithVirtualMachines({
          state: Effect.succeed(state),
          reserve: () => Effect.succeed(true),
          screenshot: () =>
            Effect.succeed({
              name: "warm",
              screenshot: { mimeType: "image/png", data: "AQID", width: 1, height: 1 },
            }),
        }),
      ),
    );
  },
);

it.effect.each([false, true])(
  "forwards the guest MCP result with isError=%s through tools/call",
  (isError) => {
    let calls = 0;
    const guest = new McpSchema.CallToolResult({
      ...decodeGuestResult({
        content: wireContent,
        structuredContent: { position: { x: 10, y: 20 } },
        isError,
      }),
      _meta: undefined,
    });
    const layer = layerWithVirtualMachines({
      control: () =>
        Effect.sync(() => {
          calls++;
          return guest;
        }),
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server.callTool({
        name: "vm_control",
        arguments: { name: "native-tile", tool: "move_mouse", arguments: { x: 10, y: 20 } },
      });
      const encoded = yield* encodeResult(result);
      expect(calls).toBe(1);
      expect(encoded).toMatchObject({
        content: wireContent,
        structuredContent: { position: { x: 10, y: 20 } },
        isError,
      });
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(layer),
    );
  },
);

it.effect("encodes decoded guest tool schemas as public MCP JSON", () => {
  const tools = decodeGuestTools([
    {
      name: "move_mouse",
      inputSchema: { type: "object", properties: { x: { type: "number" } } },
      annotations: { readOnlyHint: false },
    },
  ]).map(
    (tool) =>
      new McpSchema.Tool({
        ...tool,
        description: undefined,
        annotations: { ...tool.annotations, title: undefined },
      }),
  );
  const layer = layerWithVirtualMachines({ tools: () => Effect.succeed(tools) });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // Without names the reply is a short index; schemas come only for the tools asked for.
    const index = yield* server.callTool({ name: "vm_tools", arguments: { name: "native-tile" } });
    expect(index.structuredContent).toEqual({ tools: [{ name: "move_mouse" }] });
    const none = yield* server.callTool({
      name: "vm_tools",
      arguments: { name: "native-tile", tools: ["hotkey"] },
    });
    expect(none.structuredContent).toEqual([]);
    const result = yield* server.callTool({
      name: "vm_tools",
      arguments: { name: "native-tile", tools: ["move_mouse"] },
    });
    const encoded = yield* encodeResult(result);
    expect(encoded).toMatchObject({
      isError: false,
      structuredContent: [
        {
          name: "move_mouse",
          inputSchema: { type: "object", properties: { x: { type: "number" } } },
          annotations: { readOnlyHint: false },
        },
      ],
    });
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layer),
  );
});

it.effect.each(["vm_control", "device_screenshot"] as const)(
  "%s tells the agent why the VM call failed",
  (tool) => {
    const notOpen = new VirtualMachineError({ operation: "control", reason: "not-open" });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server.callTool({
        name: tool,
        arguments:
          tool === "vm_control"
            ? { name: "native-tile", tool: "click", arguments: {} }
            : { virtualMachine: "native-tile" },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: notOpen.message }]);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(
        layerWithVirtualMachines({
          control: () => Effect.fail(notOpen),
          screenshot: () => Effect.fail(notOpen),
        }),
      ),
    );
  },
);

it.effect("rejects ambiguous VM reuse before device discovery or open", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const offered = { virtualMachine: "native-tile" };
    for (const selectors of [
      {},
      { ...offered, hostId: "local" },
      { ...offered, platform: "ios" },
      { ...offered, deviceId: "test-phone" },
    ]) {
      const result = yield* server.callTool({
        name: "device_open",
        arguments: { reuseIdentity: "a".repeat(64), ...selectors },
      });
      expect(calls).toEqual([]);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("virtualMachine name offered by vm_create");
    }
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layerWithVirtualMachines({}, calls)),
  );
});

it.effect("bulk shutdown skips a VM closed during device shutdown and suspends the next", () => {
  const sessions = new Set(["first", "second"]);
  const suspended: string[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const bulk = yield* server.callTool({ name: "device_close", arguments: { shutdown: true } });
    expect(bulk.isError).toBe(false);
    expect(suspended).toEqual(["second"]);
    const named = yield* server.callTool({
      name: "device_close",
      arguments: { virtualMachine: "first", shutdown: true },
    });
    expect(named.isError).toBe(true);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(
      layerWithVirtualMachines(
        {
          state: Effect.sync(() => ({
            ...vmState,
            sessions: Array.from(sessions, (name) => ({ threadId, name })),
          })),
          stop: (name) =>
            Effect.gen(function* () {
              if (!sessions.delete(name))
                return yield* new VirtualMachineError({ operation: "control", reason: "not-open" });
              suspended.push(name);
            }),
        },
        undefined,
        Effect.sync(() => void sessions.delete("first")),
      ),
    ),
  );
});

it.effect("lists, opens, and closes VMs through the device tools", () => {
  const calls: Array<string> = [];
  let others = 2;
  let open = true;
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const offer = yield* server.callTool({
      name: "vm_create",
      arguments: { name: "new-copy", cpu: 4, memoryGb: 8, from: "ci-base" },
    });
    expect(JSON.stringify(offer.content)).toContain("native-tile");
    expect(JSON.stringify(offer.content)).toContain("a".repeat(64));
    yield* server.callTool({ name: "vm_delete", arguments: { name: "my-other-copy" } });
    const listed = yield* server.callTool({ name: "device_list", arguments: {} });
    expect(listed.structuredContent).toMatchObject({
      devices: [],
      virtualMachines: {
        enabled: true,
        machines: vmState.machines,
        open: ["native-tile"],
        guests: { "native-tile": guest },
        openInOtherThreads: { "native-tile": 2 },
        problem: expect.stringContaining("Ask the user to update Cua Spaces"),
        needsAttention: [{ name: "deleted-copy", reason: expect.stringContaining("Lume") }],
        host: hostInventory,
      },
    });
    expect(JSON.stringify(listed)).not.toContain("lumeRefused");
    const opened = yield* server.callTool({
      name: "device_open",
      arguments: { virtualMachine: "native-tile", reuseIdentity: "a".repeat(64) },
    });
    expect(opened.structuredContent).toMatchObject({
      virtualMachine: "native-tile",
      guest,
      otherThreads: 2,
    });
    const quickStart = (opened.structuredContent as { quickStart: string }).quickStart;
    // The agent has to learn before planning that this guest cannot build an Xcode project.
    expect(quickStart).toContain("macOS 26.5.2");
    expect(quickStart).toContain("No Xcode is installed");
    expect(quickStart).toContain("2 other threads have this VM open");
    // Suspending would end the two other threads' sessions, so the agent may only close its own.
    const refused = yield* server.callTool({
      name: "device_close",
      arguments: { virtualMachine: "native-tile", shutdown: true },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("2 other threads have this VM open");
    others = 0;
    const temporary = yield* server.callTool({
      name: "device_open",
      arguments: { virtualMachine: "native-tile", reuseIdentity: "a".repeat(64) },
    });
    expect(temporary.structuredContent).toMatchObject({
      quickStart: expect.stringContaining('virtualMachine: "native-tile", shutdown: true'),
    });
    yield* server.callTool({
      name: "device_close",
      arguments: { virtualMachine: "native-tile", shutdown: true },
    });
    const empty = yield* server.callTool({ name: "device_close", arguments: { shutdown: true } });
    expect(empty.isError).toBe(true);
    expect(JSON.stringify(empty.content)).toContain("no shutdown was attempted");
    const reopen = () =>
      server.callTool({
        name: "device_open",
        arguments: { virtualMachine: "native-tile", reuseIdentity: "a".repeat(64) },
      });
    yield* reopen();
    const bulk = yield* server.callTool({ name: "device_close", arguments: { shutdown: true } });
    expect(bulk.isError).toBe(false);
    yield* reopen();
    yield* server.callTool({ name: "device_close", arguments: {} });
    // The service checks the other threads under the suspend's lock, so the tool names its thread.
    expect(calls).toEqual([
      `create new-copy for ${threadId}`,
      `remove my-other-copy for ${threadId}`,
      `open native-tile ${threadId}`,
      `stop native-tile for ${threadId}`,
      `open native-tile ${threadId}`,
      `stop native-tile for ${threadId}`,
      `open native-tile ${threadId}`,
      `preserve native-tile for ${threadId}`,
      `open native-tile ${threadId}`,
      "close native-tile",
    ]);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(
      layerWithVirtualMachines({
        state: Effect.sync(() => ({
          ...vmState,
          sessions: open ? vmState.sessions : [],
          policies: [
            { name: "native-tile", identity: "b".repeat(64), policy: "temporary" as const },
          ],
        })),
        create: (input) =>
          Effect.gen(function* () {
            calls.push(`create ${input.name} for ${input.threadId}`);
            return yield* new VirtualMachineError({
              operation: "create",
              reason: "reuse-available",
              reusable: {
                name: "native-tile",
                identity: "b".repeat(64),
                reuseIdentity: "a".repeat(64),
              },
            });
          }),
        remove: (name, options) =>
          Effect.sync(() => void calls.push(`remove ${name} for ${options?.forThread}`)),
        list: Effect.succeed({
          ...vmState,
          lumeRefused: true,
          operations: [{ name: "new-mac", status: "failed", error: "Refused.", lumeRefused: true }],
          sessions: [
            ...vmState.sessions,
            { name: "native-tile", threadId: ThreadId.make("parent") },
            { name: "native-tile", threadId: ThreadId.make("sibling") },
          ],
          policies: [
            {
              name: "deleted-copy",
              identity: "c".repeat(64),
              policy: "temporary",
              issue: "gone",
            },
          ],
        }),
        knownGuests: Effect.succeed({ "native-tile": guest }),
        hostInventory: Effect.succeed(hostInventory),
        inspect: () => Effect.succeed(guest),
        otherSessions: () => Effect.sync(() => others),
        open: (input) =>
          Effect.sync(() => {
            expect(input.reuseIdentity).toBe("a".repeat(64));
            open = true;
            calls.push(`open ${input.name} ${input.threadId}`);
            return { name: input.name, viewerPath: "/viewer", expiresInMs: 60_000 };
          }),
        stop: (name, options) =>
          Effect.gen(function* () {
            const action = options?.preserve ? "preserve" : "stop";
            calls.push(`${action} ${name} for ${options?.forThread}`);
            if (options?.forThread !== undefined && others > 0)
              return yield* new VirtualMachineError({
                operation: "stop",
                reason: "shared",
                otherThreads: others,
              });
            open = false;
          }),
        close: (input) =>
          Effect.sync(() => {
            open = false;
            calls.push(`close ${input.name}`);
          }),
      }),
    ),
  );
});

it.effect.each([
  ["vm_exec", { name: "native-tile", command: "id" }],
  ["vm_job", { name: "native-tile", jobId: "0123456789ab" }],
  ["vm_download", { name: "native-tile", guestPath: "/tmp/a.log", relativePath: "a.log" }],
  ["vm_control", { name: "native-tile", tool: "click", arguments: {} }],
  ["vm_delete", { name: "native-tile" }],
  ["vm_create", { name: "native-tile", cpu: 4, memoryGb: 8 }],
  ["vm_upload", { name: "native-tile", relativePath: "app.zip", guestPath: "/tmp/app.zip" }],
  ["vm_tools", { name: "native-tile" }],
  ["device_list", {}],
  ["device_open", { virtualMachine: "native-tile" }],
  ["device_screenshot", { virtualMachine: "native-tile" }],
  ["device_close", { virtualMachine: "native-tile" }],
] as const)("%s requires captured and current Agent device access", ([name, args]) => {
  let calls = 0;
  const called = Effect.sync(() => {
    calls++;
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const settings = yield* ServerSettings.ServerSettingsService;
    const call = server.callTool({ name, arguments: args });
    expect((yield* call).isError).toBe(false);
    expect(calls).toBe(1);

    yield* settings.updateSettings({ enableAgentDeviceAccess: false });
    const denied = yield* call;
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain("Agent device access is turned off");
    expect(calls).toBe(1);

    yield* settings.updateSettings({ enableAgentDeviceAccess: true });
    const uncaptured = yield* call.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...invocation,
        capabilities: new Set<McpInvocationContext.McpCapability>(),
      }),
    );
    expect(uncaptured.isError).toBe(true);
    expect(calls).toBe(1);
    expect((yield* call).isError).toBe(false);
    expect(calls).toBe(2);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(
      layerWithVirtualMachines({
        state: Effect.succeed(vmState),
        list: called.pipe(Effect.as(vmState)),
        create: () => called,
        remove: () => called,
        upload: () => called,
        exec: () => called.pipe(Effect.as({ stdout: "", stderr: "", exitCode: 0 })),
        job: () =>
          called.pipe(
            Effect.as({ state: "running" as const, exitCode: null, output: "", logPath: "/l" }),
          ),
        download: () => called.pipe(Effect.as({ bytes: 1 })),
        knownGuests: Effect.succeed({}),
        hostInventory: Effect.succeed(hostInventory),
        inspect: () => Effect.succeed(null),
        otherSessions: () => Effect.succeed(0),
        tools: () => called.pipe(Effect.as([])),
        control: () => called.pipe(Effect.as(decodeGuestResult({ content: [], isError: false }))),
        open: () =>
          called.pipe(
            Effect.as({ name: "native-tile", viewerPath: "/viewer", expiresInMs: 60_000 }),
          ),
        screenshot: () =>
          called.pipe(
            Effect.as({
              name: "native-tile",
              screenshot: { mimeType: "image/png", data: "AQID", width: 1, height: 1 },
            }),
          ),
        close: () => called,
      }),
    ),
  );
});
