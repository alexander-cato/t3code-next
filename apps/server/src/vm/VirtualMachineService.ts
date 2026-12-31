import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isCommandAvailable, resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Duration from "effect/Duration";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TxReentrantLock from "effect/TxReentrantLock";
import * as McpSchema from "effect/ai/McpSchema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  VIRTUAL_MACHINE_RETENTION_DAYS,
  TEMPORARY_VM_HOURS,
  TEMPORARY_VM_LIMIT,
  VirtualMachineError,
  VirtualMachineSavedPolicy,
  VirtualMachineInventoryTarget,
  type VirtualMachineInventoryEntry,
  type VirtualMachinePolicyInput,
  VirtualMachineName,
  type VirtualMachineControlInput,
  type VirtualMachineProvisionInput,
  type VirtualMachineDownloadInput,
  type VirtualMachineExecInput,
  type VirtualMachineExecResult,
  type VirtualMachineGuest,
  type VirtualMachineHostInventory,
  type VirtualMachineJobInput,
  type VirtualMachineJobResult,
  type VirtualMachineOpenInput,
  type VirtualMachineOpenRequest,
  type VirtualMachinePolicyState,
  type VirtualMachineScreenshot,
  type VirtualMachineState,
  type VirtualMachineViewer,
  type VirtualMachineUploadInput,
} from "@t3tools/contracts/virtualMachine";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const CuaMachine = Schema.Struct({
  name: VirtualMachineName,
  status: Schema.String,
  location: Schema.String,
  runtime: Schema.NullOr(Schema.String),
});
const ExecReply = Schema.Struct({
  stdout: Schema.String,
  stderr: Schema.String,
  returncode: Schema.Number,
});
// Lume reports every VM in its store, including ones Cua and CCode did not create.
const LumeMachine = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  os: Schema.optional(Schema.NullOr(Schema.String)),
  cpuCount: Schema.optional(Schema.NullOr(Schema.Number)),
  memorySize: Schema.optional(Schema.NullOr(Schema.Number)),
  locationName: Schema.optional(Schema.String),
  savedState: Schema.optional(Schema.NullOr(Schema.Boolean)),
  diskSize: Schema.optional(Schema.Struct({ allocated: Schema.Number })),
});
type LumeMachine = typeof LumeMachine.Type;
const LumeImageRecord = Schema.fromJsonString(
  Schema.Struct({ image_info: Schema.Struct({ variant: Schema.Literal("lume") }) }),
);
const Registration = Schema.fromJsonString(
  Schema.Struct({
    name: VirtualMachineName,
    runtime_type: Schema.Literal("lume"),
    created_at: Schema.NonEmptyString,
  }),
);
const SavedPolicy = Schema.Struct({
  ...VirtualMachineSavedPolicy.fields,
  // Identities saved before this flag include the disk's device number, which macOS can change
  // on restart. One that no longer matches cannot tell a deleted disk from a renamed one.
  stableIdentity: Schema.optionalKey(Schema.Boolean),
  provisioned: Schema.optionalKey(
    Schema.Struct({
      threadId: ThreadId,
      registeredAt: Schema.NonEmptyString,
      // Older servers must never interpret this deadline as permission to delete a discovery.
      cleanupAfter: Schema.Number,
      cuaOwned: Schema.Boolean,
      source: Schema.String,
      cpu: Schema.Number,
      memory: Schema.Number,
      jobs: Schema.Array(Schema.String),
      releasedState: Schema.optionalKey(
        Schema.Struct({
          fingerprint: Schema.String,
          reuseIdentity: VirtualMachineInventoryTarget.fields.identity,
        }),
      ),
    }),
  ),
});
type SavedPolicy = typeof SavedPolicy.Type;
type Provisioned = NonNullable<SavedPolicy["provisioned"]>;
const cleanupDeadline = (policy?: SavedPolicy) =>
  policy?.provisioned?.cleanupAfter ?? policy?.cleanupAfter;
type PolicyIssue = NonNullable<VirtualMachinePolicyState["issue"]>;
const publicPolicies = (
  entries: ReadonlyArray<SavedPolicy>,
  issues: ReadonlyMap<string, PolicyIssue>,
) =>
  entries.map(({ provisioned, stableIdentity: _stable, ...entry }) => {
    const issue = issues.get(entry.identity);
    return {
      ...entry,
      ...(provisioned ? { cleanupAfter: provisioned.cleanupAfter } : {}),
      ...(issue ? { issue } : {}),
    };
  });
const PolicyRegistry = Schema.fromJsonString(Schema.Array(SavedPolicy));
const encodePolicyRegistry = Schema.encodeEffect(PolicyRegistry);
const MINUTE_MS = 60_000;
const TEMPORARY_MS = TEMPORARY_VM_HOURS * 60 * MINUTE_MS;
const CLEANUP_IDLE_MS = 30 * MINUTE_MS;
const SWEEP_MS = 5 * MINUTE_MS;
const RETENTION_MS = VIRTUAL_MACHINE_RETENTION_DAYS * 24 * 60 * MINUTE_MS;
const machineKey = (name: string) => name.toLowerCase();
const lumePower = (machine: LumeMachine) =>
  machine.status === "stopped" && machine.savedState ? "suspended" : machine.status;
const isMacMachine = (machine: LumeMachine) => (machine.os ?? "macOS").toLowerCase() === "macos";
// Apple's Virtualization framework runs at most two macOS guests per Mac.
const MACOS_GUEST_LIMIT = 2;
type Entry = { readonly name: string; readonly status: string; readonly adopted?: boolean };
// Every subscribed client receives the whole state, so an unchanged list is not published.
const sameEntries = (a: ReadonlyArray<Entry>, b: ReadonlyArray<Entry>) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.name === b[index]!.name &&
      entry.status === b[index]!.status &&
      entry.adopted === b[index]!.adopted,
  );
const ViewerTicket = Schema.Struct({ viewerPath: Schema.String, expiresAt: Schema.String });
const McpConnection = Schema.Struct({
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
});
const isVirtualMachineError = Schema.is(VirtualMachineError);
const isMcpError = Schema.is(McpSchema.McpError);
const isProcessTimeoutError = Schema.is(ProcessRunner.ProcessTimeoutError);
const isProcessSpawnError = Schema.is(ProcessRunner.ProcessSpawnError);
const isProcessOutputLimitError = Schema.is(ProcessRunner.ProcessOutputLimitError);
const isEndedSession = Schema.is(Schema.Struct({ code: Schema.Literal("session_ended") }));
const isRevivedSession = Schema.is(Schema.Struct({ revived: Schema.Literal(true) }));
const GuestRpcs = RpcGroup.make(McpSchema.Initialize, McpSchema.CallTool, McpSchema.ListTools);
const Configuration = Schema.Struct({ enabled: Schema.Boolean });
const encodeConfiguration = Schema.encodeEffect(Schema.fromJsonString(Configuration));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isLumeRefusal = (output: string) =>
  /lume API 401\b/i.test(NodeUtil.stripVTControlCharacters(output));

const commandFailure = (output: string): NonNullable<VirtualMachineError["failure"]> => {
  const text = NodeUtil.stripVTControlCharacters(output.slice(-64_000));
  if (/cua-netgw.{0,150}(?:not available|not found|missing)/i.test(text)) return "network-gateway";
  if (
    /no space left on device|not enough (?:free )?(?:disk |storage )?space|insufficient (?:disk |free )?space|ENOSPC/i.test(
      text,
    )
  )
    return "disk-space";
  if (
    /maximum (?:supported )?number of (?:supported |active )?virtual machines|number of virtual machines exceeds the limit|already runs \d+ macOS VMs|(?:running|concurrent) vm limit|virtual machine limit/i.test(
      text,
    )
  )
    return "vm-limit";
  if (
    /failed to (?:download|pull)|(?:download|pull).{0,100}(?:failed|timed out)|(?:ghcr\.io|registry).{0,120}(?:unauthorized|forbidden|connection|failed)/i.test(
      text,
    )
  )
    return "image-download";
  if (
    /failed to (?:connect|contact).{0,80}(?:lume|daemon|local service)|(?:lume|daemon).{0,100}(?:connection refused|not running|not reachable|unavailable)/i.test(
      text,
    )
  )
    return "local-service";
  if (/permission denied|operation not permitted|EACCES/i.test(text)) return "permission";
  return "command-exit";
};

// This image includes the guest service, desktop automation and development tools.
// A vanilla Lume install has SSH/VNC but cannot serve the embedded desktop viewer.
// Lume's pull API requires name:tag; Cua's dated tags are immutable.
const MACOS_IMAGE = "ghcr.io/trycua/macos:26-20261003-a7b1e34";
export const VM_VIEWER_PREFIX = "/api/vm-viewer";
// Cua's guest service can keep media sessions opening while its screen capture delivers no
// video, until the service restarts. Every viewer of that guest asks; one restart serves them.
const DESKTOP_RESTART_INTERVAL_MS = 120_000;
const RESTART_DESKTOP_COMMAND =
  '(sleep 1; launchctl kickstart -k "gui/$(id -u)/com.trycua.spacesd") >/dev/null 2>&1 &';

/**
 * Cua's sandbox record for a clone of a Lume VM that Cua did not make. With it, Cua
 * starts, forks, suspends and deletes the clone like its own; Cua fills in the address.
 */
const adoptedLumeRecord = (input: {
  readonly name: string;
  readonly cpu: number | null;
  readonly memoryGb: number | null;
  readonly token: string;
  readonly createdAt: string;
}) => ({
  name: input.name,
  runtime_type: "lume",
  image: { distro: "registry", kind: "vm", layers: [], os_type: "macos", registry: input.name },
  host: "127.0.0.1",
  api_port: 0,
  exposed_ports: {},
  vnc_port: 0,
  os_type: "macos",
  memory_mb: input.memoryGb === null ? null : Math.round(input.memoryGb * 1024),
  cpu_count: input.cpu,
  status: "stopped",
  created_at: input.createdAt,
  env_token: input.token,
  image_info: { os: "macos", spacesd: true, variant: "lume" },
  services: { env: 3211 },
});

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const jobDirectory = (id: string) => `"$HOME/.t3-vm-jobs/${id}"`;
// A saved PID alone does not name the job: after a guest reboot the job directory survives
// and the number can belong to an unrelated process. The boot session and the process's
// start time together do, so a job is only inspected or signalled while both still match.
const processIdentity = `ident() { echo "$(sysctl -n kern.bootsessionuuid 2>/dev/null) $(ps -o lstart= -p "$1" 2>/dev/null)"; }`;

export const startJobScript = (jobId: string, command: string, cwd: string | undefined) => {
  const directory = jobDirectory(jobId);
  // The command goes through a file, so the guest shell never re-parses its quoting.
  // HUP is ignored because the exec that starts the job ends at once. The exit code
  // is renamed into place so a reader never sees a half-written file.
  return [
    `d=${directory}; mkdir -p "$d" || exit 1`,
    `printf '%s\\n' ${shellQuote(command)} > "$d/command"`,
    `( trap '' HUP; { ${cwd ? `cd ${shellQuote(cwd)} && ` : ""}sh "$d/command"; } > "$d/log" 2>&1 < /dev/null; echo $? > "$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit" ) > /dev/null 2>&1 &`,
    // The identity is written before the PID, so a reader that finds a PID also finds it.
    processIdentity,
    `j=$!; ident "$j" > "$d/id"; echo "$j" > "$d/pid"; echo "$d/log"`,
  ].join("\n");
};

export const readJobScript = (jobId: string, tailBytes: number, stop: boolean) =>
  [
    `d=${jobDirectory(jobId)}; [ -d "$d" ] || { echo "T3JOB missing"; exit 0; }`,
    `p=$(cat "$d/pid" 2>/dev/null); t=`,
    processIdentity,
    // True only while the saved PID is still the process this job started.
    `own() { [ -n "$p" ] && [ -f "$d/id" ] && [ "$(cat "$d/id")" = "$(ident "$p")" ] && kill -0 "$p" 2>/dev/null; }`,
    // Every process the stop signalled; the job counts as running while one survives.
    `alive() { for q in $t; do kill -0 "$q" 2>/dev/null && return 0; done; return 1; }`,
    // Stopping ends the command's whole process tree, deepest first, and leaves the
    // wrapper alive to record the exit code. The tree is listed before signalling, since a
    // child that ignores TERM outlives its parent and is no longer under the wrapper. The
    // wrapper's exit code is not proof: it records one as soon as its own child ends.
    ...(stop
      ? [
          `tree() { for c in $(pgrep -P "$1"); do tree "$c"; done; echo "$1"; }`,
          `jobtree() { for c in $(pgrep -P "$p"); do tree "$c"; done; }`,
          `settle() { i=0; while { alive || [ ! -f "$d/exit" ]; } && [ $i -lt 10 ]; do sleep 0.5; i=$((i+1)); done; }`,
          `if [ ! -f "$d/exit" ] && own; then`,
          `  t=$(jobtree); [ -n "$t" ] && kill -TERM $t 2>/dev/null; settle`,
          `  if alive || [ ! -f "$d/exit" ]; then t="$t $(jobtree)"; for q in $t; do kill -0 "$q" 2>/dev/null && kill -KILL "$q" 2>/dev/null; done; settle; fi`,
          `fi`,
        ]
      : []),
    `if alive; then echo "T3JOB running"; elif [ -f "$d/exit" ]; then echo "T3JOB exited $(cat "$d/exit")"; elif own; then echo "T3JOB running"; else echo "T3JOB lost"; fi`,
    `echo "$d/log"; tail -c ${tailBytes} "$d/log" 2>/dev/null`,
  ].join("\n");

/** One guest command that reports what the guest can build and whether sudo needs a password. */
const GUEST_PROBE = [
  'echo "macos=$(sw_vers -productVersion)"',
  'echo "cpu=$(sysctl -n hw.ncpu)"',
  'echo "memory=$(sysctl -n hw.memsize)"',
  "echo \"diskFreeKb=$(df -k /System/Volumes/Data 2>/dev/null | awk 'NR==2{print $4}')\"",
  'echo "user=$(id -un)"',
  // xcode-select points at CommandLineTools when no Xcode is installed; xcodebuild then fails.
  'echo "xcode=$(xcodebuild -version 2>/dev/null | head -1)"',
  'echo "swift=$(swift --version 2>/dev/null | head -1)"',
  'echo "brew=$(command -v brew || ls /opt/homebrew/bin/brew 2>/dev/null)"',
  'echo "sip=$(csrutil status 2>/dev/null)"',
  'echo "sudo=$(sudo -n true 2>/dev/null && echo yes)"',
].join("; ");

export const parseGuestProbe = (stdout: string): VirtualMachineGuest | null => {
  const facts = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) facts.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  const macos = facts.get("macos");
  if (!macos) return null;
  const number = (key: string, divisor: number) => {
    const value = Number(facts.get(key));
    return Number.isFinite(value) && value > 0 ? Math.round((value / divisor) * 10) / 10 : null;
  };
  const sip = facts.get("sip") ?? "";
  return {
    macos,
    cpu: number("cpu", 1),
    memoryGb: number("memory", 1024 ** 3),
    diskFreeGb: number("diskFreeKb", 1024 ** 2),
    user: facts.get("user") ?? "",
    xcode: facts.get("xcode") || null,
    swift: facts.get("swift") || null,
    homebrew: Boolean(facts.get("brew")),
    sipEnabled: /enabled/i.test(sip) ? true : /disabled/i.test(sip) ? false : null,
    passwordlessSudo: facts.get("sudo") === "yes",
  };
};

export class VirtualMachineService extends Context.Service<
  VirtualMachineService,
  {
    readonly state: Effect.Effect<VirtualMachineState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<VirtualMachineState>, never, Scope.Scope>;
    readonly list: Effect.Effect<VirtualMachineState, VirtualMachineError>;
    readonly configure: (
      enabled: boolean,
    ) => Effect.Effect<VirtualMachineState, VirtualMachineError>;
    readonly create: (
      input: VirtualMachineProvisionInput,
    ) => Effect.Effect<void, VirtualMachineError>;
    readonly open: (
      input: VirtualMachineOpenRequest,
      agentLeaseId?: string,
    ) => Effect.Effect<VirtualMachineViewer, VirtualMachineError>;
    readonly close: (
      input: VirtualMachineOpenInput,
      expectedLeaseId?: string,
    ) => Effect.Effect<void>;
    /**
     * Suspends the VM. With `forThread`, the suspend is that thread's and is refused while
     * another thread holds the VM. The check runs under the suspend's exclusive lock, so an
     * open still waiting for its viewer counts.
     */
    readonly stop: (
      name: string,
      options?: {
        readonly forThread?: ThreadId;
        readonly releaseIdentity?: string;
        readonly preserve?: boolean;
      },
    ) => Effect.Effect<void, VirtualMachineError>;
    /** Deletes the VM, or for one adopted in place, suspends it and unregisters it from CCode. */
    readonly remove: (
      name: string,
      options?: { readonly forThread?: ThreadId },
    ) => Effect.Effect<void, VirtualMachineError>;
    readonly removeExternal: (
      target: VirtualMachineInventoryTarget,
    ) => Effect.Effect<void, VirtualMachineError>;
    readonly reserve: (
      name: string,
      threadId: ThreadId,
      expiresAt: number,
    ) => Effect.Effect<boolean>;
    readonly sweepExpired: Effect.Effect<void>;
    readonly setPolicy: (
      input: VirtualMachinePolicyInput,
    ) => Effect.Effect<void, VirtualMachineError>;
    /** Registers a stopped Lume VM made outside Cua, in place, so CCode can open it. */
    readonly adopt: (name: string) => Effect.Effect<VirtualMachineState, VirtualMachineError>;
    readonly dismiss: (name: string) => Effect.Effect<void, VirtualMachineError>;
    readonly exec: (
      threadId: ThreadId,
      input: VirtualMachineExecInput,
    ) => Effect.Effect<VirtualMachineExecResult, VirtualMachineError>;
    readonly job: (
      threadId: ThreadId,
      input: VirtualMachineJobInput,
    ) => Effect.Effect<VirtualMachineJobResult, VirtualMachineError>;
    /** What the guest can build. Probed once per power cycle; null when the probe cannot run. */
    readonly inspect: (
      threadId: ThreadId,
      name: string,
    ) => Effect.Effect<VirtualMachineGuest | null, VirtualMachineError>;
    readonly knownGuests: Effect.Effect<Readonly<Record<string, VirtualMachineGuest>>>;
    /** Every Lume VM on this Mac, so agents can see who holds the two macOS guest slots. */
    readonly hostInventory: Effect.Effect<VirtualMachineHostInventory, VirtualMachineError>;
    /** Names of the other threads' sessions on this VM. A suspend closes them all. */
    readonly otherSessions: (threadId: ThreadId, name: string) => Effect.Effect<number>;
    readonly control: (
      threadId: ThreadId,
      input: VirtualMachineControlInput,
    ) => Effect.Effect<McpSchema.CallToolResult, VirtualMachineError>;
    readonly tools: (
      threadId: ThreadId,
      name: string,
    ) => Effect.Effect<ReadonlyArray<McpSchema.Tool>, VirtualMachineError>;
    readonly screenshot: (
      threadId: ThreadId,
      name: string,
    ) => Effect.Effect<VirtualMachineScreenshot, VirtualMachineError>;
    readonly upload: (
      threadId: ThreadId,
      input: VirtualMachineUploadInput,
    ) => Effect.Effect<
      void,
      VirtualMachineError,
      ProjectService.ProjectService | ThreadManagementService.ThreadManagementService
    >;
    readonly download: (
      threadId: ThreadId,
      input: VirtualMachineDownloadInput,
    ) => Effect.Effect<
      { readonly bytes: number },
      VirtualMachineError,
      ProjectService.ProjectService | ThreadManagementService.ThreadManagementService
    >;
    readonly viewerLifetime: (leaseId: string) => Effect.Effect<void>;
    readonly viewerUpstream: (leaseId: string) => Effect.Effect<string | null>;
    /** Restarts the guest's desktop service when this lease's viewer gets no video. */
    readonly restartDesktop: (leaseId: string) => Effect.Effect<void>;
  }
>()("t3/vm/VirtualMachineService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const scope = yield* Scope.Scope;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostName = yield* HostProcess.Hostname;
  const root = path.join(config.stateDir, "virtual-machines");
  const stateDir = path.join(root, "cua");
  const settingsPath = path.join(root, "settings.json");
  const saved = yield* fs.readFileString(settingsPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Configuration))),
    Effect.orElseSucceed(() => ({ enabled: false })),
  );
  // Lume VMs the user registered in place. CCode never deletes these; it only unregisters them.
  const adoptedPath = path.join(root, "adopted.json");
  // Only a missing file means none. An unreadable one could hide an adopted VM, and treating
  // that VM as CCode's own would make removing it a deletion, so CCode then removes and adopts nothing.
  const savedAdopted = (yield* fs.exists(adoptedPath).pipe(Effect.orElseSucceed(() => true)))
    ? yield* fs
        .readFileString(adoptedPath)
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String))),
          ),
          Effect.option,
        )
    : Option.some<ReadonlyArray<string>>([]);
  const adopted = new Set(Option.getOrElse(savedAdopted, (): ReadonlyArray<string> => []));
  const isRegisteredInPlace = (name: string) =>
    [...adopted].some((entry) => machineKey(entry) === machineKey(name));
  const requireAdoptedRegistry = Option.isSome(savedAdopted)
    ? Effect.void
    : Effect.fail(new VirtualMachineError({ operation: "adopted-registry", reason: "storage" }));
  const writePrivate = (directory: string, file: string, contents: string) => {
    const partial = path.join(directory, `.${file}.partial`);
    return fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(fs.remove(partial, { force: true })),
        Effect.andThen(fs.writeFileString(partial, contents, { flag: "wx", mode: 0o600 })),
        Effect.andThen(fs.rename(partial, path.join(directory, file))),
      );
  };
  // Removals of different VMs run concurrently and share one temporary file.
  const adoptedWrites = Semaphore.makeUnsafe(1);
  const saveAdopted = adoptedWrites.withPermits(1)(
    Effect.suspend(() => encodeJson([...adopted].toSorted())).pipe(
      Effect.flatMap((contents) => writePrivate(root, "adopted.json", contents)),
    ),
  );
  const policiesPath = path.join(root, "inventory-policy.json");
  const savedPolicies = yield* fs.readFileString(policiesPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("[]"),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(PolicyRegistry)),
    Effect.option,
  );
  let policies = Option.getOrElse(savedPolicies, (): ReadonlyArray<SavedPolicy> => []);
  // Display only. Anything that acts on missing files checks again under the configuration lock.
  let policyIssues: ReadonlyMap<string, PolicyIssue> = new Map();
  const requirePolicyRegistry = Option.isSome(savedPolicies)
    ? Effect.void
    : Effect.fail(new VirtualMachineError({ operation: "inventory-policy", reason: "storage" }));
  /** Whether an older template record that no longer matches could still mean a disk of this name. */
  const hasOutdatedTemplate = (name: string) =>
    policies.some(
      (entry) =>
        entry.policy === "template" &&
        !entry.stableIdentity &&
        machineKey(entry.name) === machineKey(name),
    );
  const writePolicies = Effect.fn("VirtualMachineService.writePolicies")(function* (
    next: ReadonlyArray<SavedPolicy>,
  ) {
    yield* encodePolicyRegistry(next).pipe(
      Effect.flatMap((contents) => writePrivate(root, "inventory-policy.json", contents)),
      Effect.mapError(
        (cause) =>
          new VirtualMachineError({ operation: "inventory-policy", reason: "storage", cause }),
      ),
    );
    policies = next;
    inventoryRevision++;
    yield* publish((value) => ({
      ...value,
      policies: publicPolicies(policies, policyIssues),
      ...(value.inventory
        ? {
            inventory: value.inventory.map(({ cleanupAfter: _previous, ...entry }) => {
              const policy = policies.find(
                (candidate) =>
                  candidate.name === entry.name && candidate.identity === entry.identity,
              );
              const template = policy?.policy === "template";
              const cleanupAfter = cleanupDeadline(policy);
              const canSchedule =
                entry.canCopy &&
                !template &&
                !hasOutdatedTemplate(entry.name) &&
                !isRegisteredInPlace(entry.name) &&
                value.external?.some((machine) => machine.name === entry.name) === true;
              return {
                ...entry,
                template,
                canSchedule,
                canDelete: canSchedule,
                ...(cleanupAfter === undefined ? {} : { cleanupAfter }),
              };
            }),
          }
        : {}),
    }));
  });
  let cloningSource: string | undefined;
  const idleSince = new Map<string, number>();
  const goneSince = new Map<string, number>();
  const keptReasons = new Map<string, string>();
  // Reservations live only in this server process. A renewal protects the same copy
  // until expiry even before the thread has opened a viewer.
  const reservedUntil = new WeakMap<Provisioned, number>();
  const temporaryPolicy = (name: string) =>
    policies.find((entry) => entry.provisioned && machineKey(entry.name) === machineKey(name));
  // Guest calls hold a shared configuration lock. Serialize their registry updates across VMs.
  const leaseWrites = Semaphore.makeUnsafe(1);
  const updateLease = Effect.fn("VirtualMachineService.updateLease")(function* (
    name: string,
    change: (lease: Provisioned) => Provisioned,
  ) {
    if (!temporaryPolicy(name)) return;
    yield* leaseWrites.withPermits(1)(
      Effect.gen(function* () {
        const policy = temporaryPolicy(name);
        if (!policy?.provisioned) return;
        const next = change(policy.provisioned);
        if (next === policy.provisioned) return;
        const cleanupAfter = (yield* Clock.currentTimeMillis) + TEMPORARY_MS;
        idleSince.delete(policy.identity);
        yield* Effect.uninterruptible(
          writePolicies(
            policies.map((entry) =>
              entry === policy ? { ...policy, provisioned: { ...next, cleanupAfter } } : entry,
            ),
          ),
        );
      }),
    );
  });
  const cuaVmm = (name: string) => path.join(homeDirectory, ".cua", "vmm", "lume", name);
  const state = yield* Ref.make<VirtualMachineState>({
    enabled: saved.enabled,
    available: false,
    unavailableReason: null,
    hostName,
    policies: publicPolicies(policies, policyIssues),
    machines: [],
    sessions: [],
    closedSessions: [],
    operations: [],
  });
  let inventoryRevision = 0;
  let inventoryRequest = 0;
  let publishedInventoryRequest = 0;
  let publishedExternalRequest = 0;
  const changes = yield* PubSub.unbounded<VirtualMachineState>();
  const configurationLock = yield* TxReentrantLock.make();
  const locks = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const withKeyLock = <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
    permits: { readonly take: number; readonly total: number } = { take: 1, total: 1 },
  ) =>
    Effect.suspend(() => {
      const entry = locks.get(key) ?? {
        semaphore: Semaphore.makeUnsafe(permits.total),
        users: 0,
      };
      locks.set(key, entry);
      entry.users++;
      return entry.semaphore
        .withPermits(permits.take)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (--entry.users === 0) locks.delete(key);
            }),
          ),
        );
    });
  // Guest calls share a VM; suspend and delete take every permit and run alone.
  // A thread/VM pair serializes its MCP transport and session changes.
  // Disabling waits for these calls before revoking their sessions.
  const MACHINE_PERMITS = 1024;
  const withMachine = <A, E, R>(
    name: string,
    effect: Effect.Effect<A, E, R>,
    options: { readonly threadId?: ThreadId; readonly exclusive?: boolean } = {},
  ) =>
    TxReentrantLock.withReadLock(
      configurationLock,
      withKeyLock(
        `machine:${name}`,
        options.threadId
          ? withKeyLock(`${options.threadId.length}:${options.threadId}:${name}`, effect)
          : effect,
        { take: options.exclusive ? MACHINE_PERMITS : 1, total: MACHINE_PERMITS },
      ),
    );
  const http = Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient);
  const guestConnections = new Map<
    string,
    {
      name: string;
      threadId: ThreadId;
      client: RpcClient.RpcClient<RpcGroup.Rpcs<typeof GuestRpcs>, RpcClientError.RpcClientError>;
      scope: Scope.Closeable;
      cursorSessions: Set<string | undefined>;
    }
  >();
  const leases = new Map<
    string,
    { name: string; threadId: ThreadId; origin: string; expiresAt: number }
  >();
  const desktopRestarts = new Map<string, number>();
  type ClosedBy = NonNullable<VirtualMachineError["closedBy"]>;
  // Why a thread lost its session, so its next tool call can say so. Cleared on reopen.
  const closures = new Map<string, ClosedBy>();
  const sessionKey = (threadId: ThreadId, name: string) => `${threadId.length}:${threadId}:${name}`;
  const recordClosures = (
    sessions: ReadonlyArray<{ readonly name: string; readonly threadId: ThreadId }>,
    closedBy: ClosedBy,
  ) => {
    for (const session of sessions) {
      const key = sessionKey(session.threadId, session.name);
      closures.delete(key);
      closures.set(key, closedBy);
    }
    while (closures.size > 256) closures.delete(closures.keys().next().value!);
  };
  const guests = new Map<string, VirtualMachineGuest>();
  const sessionLeases = new WeakMap<VirtualMachineOpenInput, string>();

  /** Clients following the state. */
  let watchers = 0;
  const publish = Effect.fn("VirtualMachineService.publish")(function* (
    update: (value: VirtualMachineState) => VirtualMachineState,
  ) {
    const [previous, next] = yield* Ref.modify(state, (value) => {
      const updated = update(value);
      return [[value, updated] as const, updated];
    });
    // Every subscribed client receives the whole state, so unchanged updates are dropped.
    if (next !== previous) yield* PubSub.publish(changes, next);
    return next;
  });
  const withLumeRefusal = (value: VirtualMachineState, refused: boolean): VirtualMachineState => {
    if ((value.lumeRefused ?? false) === refused) return value;
    if (refused) return { ...value, lumeRefused: true };
    const { lumeRefused: _previous, ...rest } = value;
    // Creations that failed only because of the refusal would keep telling people to update Cua.
    return { ...rest, operations: rest.operations.filter((operation) => !operation.lumeRefused) };
  };
  const setLumeRefused = (refused: boolean) => publish((value) => withLumeRefusal(value, refused));

  const childEnvironment = Effect.fn("VirtualMachineService.childEnvironment")(
    function* () {
      if (environment.CUA_NETGW !== undefined) return undefined;
      const executable = yield* resolveCommandPath("cua", { env: environment });
      if (!executable) return undefined;
      // Cua's macOS sibling lookup retains launcher symlinks, hiding the bundled gateway.
      const real = yield* fs.realPath(executable).pipe(Effect.orElseSucceed(() => null));
      if (!real) return undefined;
      const gateway = path.join(path.dirname(real), "cua-netgw");
      if (!(yield* isCommandAvailable(gateway, { env: environment }))) return undefined;
      return { ...environment, CUA_NETGW: gateway };
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  const failCommand = Effect.fn("VirtualMachineService.failCommand")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    cause: ProcessRunner.ProcessRunError | ProcessRunner.ProcessRunOutput,
  ) {
    const result = "stdout" in cause ? cause : undefined;
    const text = result ? `${result.stderr.slice(-32_000)}\n${result.stdout.slice(-32_000)}` : "";
    const refused = isLumeRefusal(text);
    if (refused) yield* setLumeRefused(true);
    // The message says VMs can't be opened or created, so other commands keep their own error.
    const lumeRefused = refused && (operation === "start" || operation === "create");
    const failure = lumeRefused
      ? "local-service"
      : result
        ? result.timedOut
          ? "timeout"
          : commandFailure(text)
        : isProcessTimeoutError(cause)
          ? "timeout"
          : isProcessSpawnError(cause)
            ? "spawn"
            : isProcessOutputLimitError(cause)
              ? "output-limit"
              : "read";
    const command =
      args[0] === "sandbox" &&
      [
        "create",
        "ls",
        "resume",
        "suspend",
        "rm",
        "view",
        "mcp",
        "exec",
        "cp",
        "screenshot",
      ].includes(args[1] ?? "")
        ? `cua sandbox ${args[1]}`
        : operation === "inventory"
          ? "lume ls"
          : args[0] === "clone"
            ? "lume clone"
            : args[0] === "delete"
              ? "lume delete"
              : "cua";
    const diagnosticId = `vm-${(yield* random.uuidV4().pipe(Effect.orDie)).replaceAll("-", "").slice(0, 12)}`;
    const details = {
      operation,
      reason: "command-failed" as const,
      command,
      failure,
      ...(lumeRefused ? { lumeRefused } : {}),
      exitCode: result?.code ?? undefined,
      diagnosticId,
    };
    yield* Effect.logWarning(
      "Virtual machine command failed",
      new VirtualMachineError({ ...details, cause }),
    );
    return yield* new VirtualMachineError(details);
  });
  const run = Effect.fn("VirtualMachineService.run")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly timeout?: Duration.Input;
      readonly allowFailure?: boolean;
      readonly env?: Record<string, string>;
    },
  ) {
    const base = yield* childEnvironment();
    const result = yield* runner
      .run({
        command: "cua",
        args: ["--embedded", "--state-dir", stateDir, "--json", ...args],
        env: options?.env ? { ...(base ?? environment), ...options.env } : base,
        timeout: options?.timeout ?? "60 seconds",
        maxOutputBytes: 8 * 1024 * 1024,
      })
      .pipe(Effect.catch((cause) => failCommand(operation, args, cause)));
    if (result.code !== 0 && !options?.allowFailure) {
      return yield* failCommand(operation, args, result);
    }
    if (["create", "start", "stop", "delete"].includes(operation)) inventoryRevision++;
    return result;
  });
  const decode = <S extends Schema.Top>(schema: S, value: string) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.mapError(
        (cause) =>
          new VirtualMachineError({ operation: "decode", reason: "invalid-response", cause }),
      ),
    );
  const disconnectGuest = Effect.fn("VirtualMachineService.disconnectGuest")(function* (
    name?: string,
    threadId?: ThreadId,
  ) {
    for (const [id, connection] of guestConnections) {
      if (
        (name === undefined || connection.name === name) &&
        (threadId === undefined || connection.threadId === threadId)
      ) {
        guestConnections.delete(id);
        yield* Scope.close(connection.scope, Exit.void);
      }
    }
  });
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      leases.clear();
      yield* disconnectGuest();
      yield* publish((value) => ({ ...value, sessions: [] }));
    }),
  );
  // A running guest keeps its address and token, and Cua takes seconds to read them.
  // Starting, suspending or deleting a VM, or a call they fail, drops them.
  const guestSettings = new Map<string, typeof McpConnection.Type>();
  // A broken transport may mean the guest restarted with a new address or token.
  const evictGuest = (name: string, threadId: ThreadId) =>
    disconnectGuest(name, threadId).pipe(
      Effect.andThen(Effect.sync(() => guestSettings.delete(name))),
    );
  const guestEnvironment = Effect.fn("VirtualMachineService.guestEnvironment")(function* (
    name: string,
  ) {
    const cached = guestSettings.get(name);
    if (cached) return cached;
    const connection = yield* run("connect", [
      "sandbox",
      "mcp",
      `local:${name}`,
      "env",
      "config",
      "--show-secrets",
    ]);
    const settings = yield* decode(McpConnection, connection.stdout);
    guestSettings.set(name, settings);
    return settings;
  });
  const guestClient = Effect.fn("VirtualMachineService.guestClient")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    const key = `${threadId.length}:${threadId}:${name}`;
    const existing = guestConnections.get(key);
    if (existing) return existing;
    const settings = yield* guestEnvironment(name);
    const connectionScope = yield* Scope.fork(scope, "sequential");
    // Cua ends lifecycle sessions and invalidates AX tokens when an MCP transport
    // closes. Keep its negotiated transport ID private and reuse it for this thread and VM.
    let sessionId: string | undefined;
    const client = http.pipe(
      HttpClient.mapRequest((request) =>
        HttpClientRequest.setHeaders(request, {
          ...settings.headers,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        }),
      ),
      HttpClient.transformResponse(
        Effect.tap((response) =>
          Effect.sync(() => {
            sessionId = response.headers["mcp-session-id"] ?? sessionId;
          }),
        ),
      ),
      HttpClient.filterStatusOk,
    );
    const connect = Effect.gen(function* () {
      // Effect's RPC tracing fields are outside MCP's strict JSON-RPC envelope.
      const rpc = yield* RpcClient.make(GuestRpcs, { disableTracing: true }).pipe(
        Effect.provide(
          // Prefixing an empty RPC path adds a slash; Cua requires exactly /mcp.
          RpcClient.layerProtocolHttp({
            url: "",
            transformClient: (httpClient) =>
              HttpClient.mapRequest(httpClient, HttpClientRequest.setUrl(settings.url)),
          }).pipe(
            Layer.provide(RpcSerialization.layerJsonRpc()),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          ),
        ),
      );
      yield* Effect.addFinalizer(() =>
        sessionId
          ? client.del(settings.url).pipe(Effect.timeout("5 seconds"), Effect.ignore)
          : Effect.void,
      );
      const initialized = yield* rpc.initialize({
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t3-code", version: "1" },
      });
      if (initialized.protocolVersion !== "2025-06-18" || !sessionId) {
        return yield* new VirtualMachineError({ operation: "connect", reason: "invalid-response" });
      }
      yield* client.post(settings.url, {
        body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      return rpc;
    }).pipe(
      Effect.provideService(Scope.Scope, connectionScope),
      Effect.timeout("60 seconds"),
      Effect.onError(() =>
        Scope.close(connectionScope, Exit.void).pipe(
          Effect.andThen(Effect.sync(() => guestSettings.delete(name))),
        ),
      ),
      Effect.mapError((cause) =>
        isVirtualMachineError(cause)
          ? cause
          : new VirtualMachineError({ operation: "connect", reason: "command-failed", cause }),
      ),
    );
    const rpc = yield* connect;
    const established = {
      name,
      threadId,
      client: rpc,
      scope: connectionScope,
      cursorSessions: new Set<string | undefined>(),
    };
    guestConnections.set(key, established);
    return established;
  });
  const requireEnabled = Effect.fn("VirtualMachineService.requireEnabled")(function* () {
    if (!(yield* Ref.get(state)).enabled)
      return yield* new VirtualMachineError({ operation: "access", reason: "disabled" });
    if (platform !== "darwin" || arch !== "arm64")
      return yield* new VirtualMachineError({ operation: "access", reason: "unavailable" });
  });
  const managedMachines = Effect.fn("VirtualMachineService.managedMachines")(function* () {
    const result = yield* run("list", ["sandbox", "ls", "--local", "--no-size"]);
    return (yield* decode(Schema.Array(CuaMachine), result.stdout))
      .filter((machine) => machine.location === "local" && machine.runtime === "lume")
      .map(({ name, status }) =>
        adopted.has(name) ? { name, status, adopted: true } : { name, status },
      );
  });
  /**
   * Whether Lume turns Cua away. `cua sandbox ls` hides that and repeats each VM's last known
   * status, so this asks about one VM. Undefined when that failed without showing either way.
   */
  const lumeRefuses = (name: string) =>
    run("check", ["sandbox", "info", `local:${name}`], {
      allowFailure: true,
      timeout: "15 seconds",
    }).pipe(
      Effect.map((result) => {
        if (result.code === 0) return false;
        const text = `${result.stderr}\n${result.stdout}`;
        if (isLumeRefusal(text)) return true;
        // Lume answered for this VM. Cua then leaves one alone that it did not make, such as
        // CCode's copies of Lume VMs.
        return /lume API 404\b|Lume has a VM named '/i.test(NodeUtil.stripVTControlCharacters(text))
          ? false
          : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );
  const requireLumeAccess = Effect.fn("VirtualMachineService.requireLumeAccess")(function* (
    operation: string,
    name: string | undefined,
  ) {
    if (name === undefined) return;
    const refused = yield* lumeRefuses(name);
    if (refused !== undefined) yield* setLumeRefused(refused);
    if (refused)
      return yield* new VirtualMachineError({
        operation,
        reason: "command-failed",
        command: "cua sandbox info",
        failure: "local-service",
        lumeRefused: true,
      });
  });
  const list = Effect.fn("VirtualMachineService.list")(function* (withExternal = false) {
    const request = ++inventoryRequest;
    let revision = inventoryRevision;
    const available =
      platform === "darwin" &&
      arch === "arm64" &&
      (yield* isCommandAvailable("lume", { env: environment }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      )) &&
      (yield* isCommandAvailable("cua", { env: environment }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ));
    const unavailableReason = available
      ? null
      : "Local macOS VMs need an Apple silicon Mac with Lume and Cua 0.4 or later installed.";
    const before = yield* publish((value) =>
      value.available === available && value.unavailableReason === unavailableReason
        ? value
        : { ...value, available, unavailableReason },
    );
    if (!before.enabled || !available) return before;
    const [{ machines, refused }, snapshot] = yield* Effect.all(
      [
        managedMachines().pipe(
          // Only a refusal that is showing is checked again, so healthy listings stay fast.
          Effect.flatMap((machines) =>
            withExternal && before.lumeRefused && machines[0]
              ? Effect.map(lumeRefuses(machines[0].name), (refused) => ({ machines, refused }))
              : Effect.succeed({ machines, refused: undefined }),
          ),
        ),
        // A failed Lume refresh must not hide CCode's own VMs or offer stale external actions.
        withExternal ? loadLumeInventory().pipe(Effect.option) : Effect.succeedNone,
      ],
      { concurrency: 2 },
    );
    let described = Option.isSome(snapshot)
      ? yield* describeInventory(snapshot.value, machines)
      : undefined;
    if (Option.isSome(snapshot) && described && (yield* updateIdentities(described.disks))) {
      revision++;
      described = yield* describeInventory(snapshot.value, machines);
    }
    const details = described?.entries ?? [];
    // Without a complete listing nothing is known, so no record is reported as a problem.
    const issues = new Map<string, PolicyIssue>();
    if (Option.isSome(snapshot) && described)
      for (const policy of policies) {
        const disk = described.disks.find((entry) => entry.name === policy.name);
        const issue = disk
          ? [disk.identity, disk.legacyIdentity].includes(policy.identity)
            ? undefined
            : "unverified"
          : yield* findMissingFiles(policy, snapshot.value.hosts, described.storage);
        if (issue) issues.set(policy.identity, issue);
      }
    return yield* publish((value) => {
      if (revision !== inventoryRevision) return value;
      let next = value;
      if (withExternal && request >= publishedExternalRequest) {
        publishedExternalRequest = request;
        const external = Option.match(snapshot, {
          onNone: () => [],
          onSome: ({ hosts, owned }) => {
            const names = new Set<string>();
            return hosts
              .filter((machine) => {
                const key = machineKey(machine.name);
                if (
                  names.has(key) ||
                  owned.has(key) ||
                  !isMacMachine(machine) ||
                  !isVirtualMachineName(machine.name) ||
                  machines.some((entry) => machineKey(entry.name) === key)
                )
                  return false;
                names.add(key);
                return true;
              })
              .map((machine) => ({
                name: machine.name,
                status:
                  hosts.filter((host) => machineKey(host.name) === machineKey(machine.name))
                    .length > 1
                    ? "ambiguous"
                    : lumePower(machine),
              }))
              .toSorted((a, b) => a.name.localeCompare(b.name));
          },
        });
        policyIssues = issues;
        const saved = publicPolicies(policies, issues);
        if (
          !sameEntries(value.external ?? [], external) ||
          !NodeUtil.isDeepStrictEqual(value.inventory ?? [], details) ||
          !NodeUtil.isDeepStrictEqual(value.policies ?? [], saved)
        ) {
          next = { ...value, external, inventory: details, policies: saved };
        }
        if (refused !== undefined) next = withLumeRefusal(next, refused);
      }
      if (request < publishedInventoryRequest) return next;
      publishedInventoryRequest = request;
      return sameEntries(next.machines, machines) ? next : { ...next, machines };
    });
  });
  const requireMachine = Effect.fn("VirtualMachineService.requireMachine")(function* (
    name: string,
  ) {
    yield* requireEnabled();
    const current = yield* list();
    const machine = current.machines.find((entry) => entry.name === name);
    if (!machine)
      return yield* new VirtualMachineError({ operation: "lookup", reason: "not-found" });
    return machine;
  });
  const requireOpen = Effect.fn("VirtualMachineService.requireOpen")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    yield* requireEnabled();
    if (
      !(yield* Ref.get(state)).sessions.some(
        (session) => session.name === name && session.threadId === threadId,
      )
    ) {
      const closedBy = closures.get(sessionKey(threadId, name));
      return yield* new VirtualMachineError({
        operation: "control",
        reason: "not-open",
        ...(closedBy === undefined ? {} : { closedBy }),
      });
    }
  });
  const forget = Effect.fn("VirtualMachineService.forget")(function* (
    name: string,
    threadId: ThreadId | undefined,
    closedBy: ClosedBy,
  ) {
    const id = yield* random.uuidV4().pipe(Effect.orDie);
    recordClosures(
      (yield* Ref.get(state)).sessions.filter(
        (session) =>
          session.name === name && (threadId === undefined || session.threadId === threadId),
      ),
      closedBy,
    );
    yield* disconnectGuest(name, threadId);
    for (const [id, lease] of leases)
      if (lease.name === name && (threadId === undefined || lease.threadId === threadId))
        leases.delete(id);
    yield* publish((value) => {
      const closing =
        threadId === undefined
          ? value.sessions.filter((session) => session.name === name)
          : [{ name, threadId }];
      return {
        ...value,
        closedSessions: [
          ...(value.closedSessions ?? []).filter(
            (session) =>
              !closing.some(
                (entry) => entry.name === session.name && entry.threadId === session.threadId,
              ),
          ),
          ...closing.map((session) => ({ ...session, id })),
        ],
        sessions: value.sessions.filter(
          (session) =>
            session.name !== name || (threadId !== undefined && session.threadId !== threadId),
        ),
      };
    });
  });
  const configure = Effect.fn("VirtualMachineService.configure")(function* (enabled: boolean) {
    if (
      !enabled &&
      (yield* Ref.get(state)).operations.some((operation) => operation.status === "creating")
    ) {
      return yield* new VirtualMachineError({ operation: "configure", reason: "busy" });
    }
    yield* fs
      .makeDirectory(root, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new VirtualMachineError({ operation: "configure", reason: "storage", cause }),
        ),
      );
    yield* writeFileStringAtomically({
      filePath: settingsPath,
      contents: yield* encodeConfiguration({ enabled }).pipe(Effect.orDie),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new VirtualMachineError({ operation: "configure", reason: "storage", cause }),
      ),
    );
    if (!enabled) {
      leases.clear();
      recordClosures((yield* Ref.get(state)).sessions, "disable");
      yield* disconnectGuest();
    }
    yield* publish((value) => ({ ...value, enabled, sessions: enabled ? value.sessions : [] }));
    return yield* list(true);
  });
  const lumeMachines = Effect.fn("VirtualMachineService.lumeMachines")(function* () {
    const args = ["ls", "--format", "json"];
    const result = yield* runner
      .run({ command: "lume", args, timeout: "30 seconds", maxOutputBytes: 1024 * 1024 })
      .pipe(Effect.catch((cause) => failCommand("inventory", args, cause)));
    if (result.code !== 0) return yield* failCommand("inventory", args, result);
    // Lume can print a timestamped log line ahead of its JSON.
    const machines = yield* decode(
      Schema.Array(LumeMachine),
      result.stdout.replace(/^\[\d{4}-\d\d-\d\dT[^\n]*\n?/gm, ""),
    );
    return machines;
  });
  // Cua lists the Lume VMs it made, its cached base images included, in this folder.
  const cuaOwned = fs.readDirectory(path.join(homeDirectory, ".cua", "vmm", "lume", "owned")).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
    Effect.map((files) => new Set(files.map((file) => machineKey(file.replace(/\.json$/, ""))))),
    Effect.mapError(
      (cause) => new VirtualMachineError({ operation: "inventory", reason: "storage", cause }),
    ),
  );
  const isVirtualMachineName = Schema.is(VirtualMachineName);
  const loadLumeInventory = Effect.fn("VirtualMachineService.loadLumeInventory")(function* () {
    const [hosts, owned] = yield* Effect.all([lumeMachines(), cuaOwned], { concurrency: 2 });
    return { hosts, owned };
  });
  type LumeInventory = Effect.Success<ReturnType<typeof loadLumeInventory>>;

  const lumeHome = Effect.fn("VirtualMachineService.lumeHome")(function* () {
    const result = yield* runner
      .run({
        command: "lume",
        args: ["config", "storage", "list"],
        timeout: "30 seconds",
        maxOutputBytes: 64 * 1024,
      })
      .pipe(Effect.option);
    if (Option.isNone(result) || result.value.code !== 0) return;
    // Lume prints unescaped paths. Only its complete single-store response is unambiguous.
    const listing = result.value.stdout;
    const homeListing = "VM Storage Locations:\n  - home: ";
    const suffix = " (default)\n";
    const tildeHome = listing === `${homeListing}~/.lume${suffix}`;
    const processHomeStore = path.join(homeDirectory, ".lume");
    if (!tildeHome && listing !== `${homeListing}${processHomeStore}${suffix}`) return;
    const canonicalHome = yield* fs.realPath(homeDirectory).pipe(Effect.option);
    if (Option.isNone(canonicalHome)) return;
    const expected = path.join(canonicalHome.value, ".lume");
    let expanded = processHomeStore;
    if (tildeHome) {
      // Lume uses NSString tilde expansion, including Foundation's home overrides.
      const native = yield* runner
        .run({
          command: "/usr/bin/osascript",
          args: [
            "-l",
            "JavaScript",
            "-e",
            'ObjC.import("Foundation"); ObjC.unwrap($("~/.lume").stringByExpandingTildeInPath)',
          ],
          timeout: "10 seconds",
          maxOutputBytes: 64 * 1024,
        })
        .pipe(Effect.option);
      if (Option.isNone(native) || native.value.code !== 0) return;
      expanded = native.value.stdout.replace(/\n$/, "");
    }
    if (!path.isAbsolute(expanded) || /\p{Cc}/u.test(expanded)) return;
    const actual = yield* fs.realPath(expanded).pipe(Effect.option);
    if (Option.getOrUndefined(actual) === expected) return expected;
  });

  // Path, inode and creation time. The device number is left out because macOS can assign a new
  // one on restart. APFS never reuses an inode number, so a disk recreated at the same path has
  // another one. A clone inherits its source's creation time but not its inode or path.
  const diskIdentity = (...parts: ReadonlyArray<string>) =>
    digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(parts.map((part) => `${part.length}:${part}`).join("")),
    );
  // A template follows the backing disk even when Lume changes the guest's configuration.
  // The home layout provides a path we can verify against the disk's filesystem identity.
  const inspectDisk = Effect.fn("VirtualMachineService.inspectDisk")(function* (
    machine: LumeMachine,
    storage: string | undefined,
  ) {
    if (machine.locationName !== "home" || !storage) return;
    const directory = path.join(storage, machine.name);
    const disk = path.join(directory, "disk.img");
    const absolute = yield* fs.realPath(disk).pipe(Effect.option);
    if (Option.getOrUndefined(absolute) !== disk) return;
    const [stat, folder] = yield* Effect.all(
      [fs.stat(disk).pipe(Effect.option), fs.stat(directory).pipe(Effect.option)],
      { concurrency: 2 },
    );
    if (Option.isNone(stat) || stat.value.type !== "File") return;
    const { dev, ino, birthtime, mtime } = stat.value;
    if (Option.isNone(ino) || Option.isNone(birthtime) || Option.isNone(mtime)) return;
    const file = [String(ino.value), String(+birthtime.value)];
    const identity = yield* diskIdentity(disk, ...file);
    const legacyIdentity = yield* diskIdentity(disk, String(dev), ...file);
    const directoryMtime = Option.flatMap(folder, (info) => info.mtime);
    if (Option.isNone(directoryMtime)) return;
    return { identity, legacyIdentity, modifiedAt: Math.max(+mtime.value, +directoryMtime.value) };
  });
  const isIdle = (name: string, current: VirtualMachineState) =>
    machineKey(name) !== cloningSource &&
    !current.sessions.some((entry) => machineKey(entry.name) === machineKey(name)) &&
    !current.operations.some(
      (entry) => machineKey(entry.name) === machineKey(name) && entry.status === "creating",
    );
  /**
   * Whether the VM behind a saved record is missing from Lume. A disk found under another name
   * is "not-found", never "gone". Every refused, partial or unexpected answer returns undefined,
   * which means unknown.
   */
  const findMissingFiles = Effect.fn("VirtualMachineService.findMissingFiles")(
    function* (
      policy: SavedPolicy,
      hosts: ReadonlyArray<LumeMachine>,
      storage: string | undefined,
    ) {
      const key = machineKey(policy.name);
      const now = yield* Clock.currentTimeMillis;
      if (
        !storage ||
        hosts.some((host) => machineKey(host.name) === key) ||
        !isIdle(policy.name, yield* Ref.get(state)) ||
        (policy.provisioned && (reservedUntil.get(policy.provisioned) ?? 0) > now)
      )
        return;
      const entries = yield* fs.readDirectory(storage);
      if (entries.some((entry) => machineKey(entry) === key)) return;
      const absent = (file: string) =>
        fs.stat(file).pipe(
          Effect.as(false),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(true),
          ),
        );
      if (!(yield* absent(path.join(storage, policy.name)))) return;
      // The record names no path of its own, so test every remaining disk under the saved name.
      const saved = path.join(storage, policy.name, "disk.img");
      for (const entry of entries) {
        const directory = path.join(storage, entry);
        if ((yield* fs.stat(directory)).type !== "Directory") continue;
        const disk = path.join(directory, "disk.img");
        if (yield* absent(disk)) continue;
        const { dev, ino, birthtime } = yield* fs.stat(disk);
        if (Option.isNone(ino) || Option.isNone(birthtime)) return;
        const file = [String(ino.value), String(+birthtime.value)];
        if (
          policy.identity === (yield* diskIdentity(saved, ...file)) ||
          policy.identity === (yield* diskIdentity(saved, String(dev), ...file))
        )
          return "not-found" as const;
      }
      return policy.stableIdentity ? ("gone" as const) : ("not-found" as const);
    },
    Effect.orElseSucceed(() => undefined),
  );
  /** Runs the check above against a fresh Lume listing. The caller holds the configuration lock. */
  const verifyMissingFiles = Effect.fn("VirtualMachineService.verifyMissingFiles")(
    function* (policy: SavedPolicy) {
      if (!(yield* Ref.get(state)).enabled) return;
      // Most records have files, and this answers that without starting Lume.
      if (yield* fs.exists(path.join(homeDirectory, ".lume", policy.name))) return;
      const storage = yield* lumeHome();
      if (!storage) return;
      return yield* findMissingFiles(policy, yield* lumeMachines(), storage);
    },
    Effect.orElseSucceed(() => undefined),
  );
  /**
   * Rewrites records saved with a device number while that number still matches their disk. A record
   * that authorized a deletion loses that: it may have been shown as unverified until now, with a
   * promise that CCode won't delete the VM.
   */
  const updateIdentities = Effect.fn("VirtualMachineService.updateIdentities")(function* (
    disks: ReadonlyArray<{
      readonly name: string;
      readonly identity: string;
      readonly legacyIdentity: string;
    }>,
  ) {
    const update = (entry: SavedPolicy): SavedPolicy | undefined => {
      const { provisioned } = entry;
      const base = disks.find((disk) => provisioned?.source.startsWith(`${disk.legacyIdentity}:`));
      const next =
        provisioned && base
          ? {
              ...entry,
              provisioned: {
                ...provisioned,
                source: provisioned.source.replace(base.legacyIdentity, base.identity),
              },
            }
          : entry;
      const disk = entry.stableIdentity
        ? undefined
        : disks.find(
            (candidate) =>
              candidate.name === entry.name &&
              (candidate.legacyIdentity === entry.identity ||
                candidate.identity === entry.identity),
          );
      if (
        !disk ||
        policies.some(
          (other) =>
            other !== entry && other.name === entry.name && other.identity === disk.identity,
        )
      )
        return next;
      if (disk.identity === entry.identity) return { ...next, stableIdentity: true };
      if (!next.provisioned)
        return entry.policy === "temporary"
          ? undefined
          : { ...next, identity: disk.identity, stableIdentity: true };
      // The saved release was hashed with the old identity. Without it this VM is only ever kept.
      const { releasedState: _released, ...lease } = next.provisioned;
      return { ...next, identity: disk.identity, stableIdentity: true, provisioned: lease };
    };
    if (Option.isNone(savedPolicies) || policies.every((entry) => update(entry) === entry))
      return false;
    return yield* TxReentrantLock.withReadLock(
      configurationLock,
      leaseWrites.withPermits(1)(
        Effect.suspend(() => {
          const next = policies.map(update);
          if (next.every((entry, index) => entry === policies[index])) return Effect.succeed(false);
          for (const [index, { provisioned }] of policies.entries()) {
            const reserved = provisioned && reservedUntil.get(provisioned);
            const lease = next[index]?.provisioned;
            if (reserved !== undefined && lease) reservedUntil.set(lease, reserved);
          }
          return Effect.uninterruptible(
            writePolicies(next.filter((entry) => entry !== undefined)),
          ).pipe(Effect.as(true));
        }),
      ),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not update saved VM identities", error).pipe(Effect.as(false)),
      ),
    );
  });
  const describeInventory = Effect.fn("VirtualMachineService.describeInventory")(function* (
    { hosts, owned }: LumeInventory,
    managed: ReadonlyArray<Entry>,
  ) {
    const current = yield* Ref.get(state);
    const storage =
      policies.length > 0 || hosts.some((host) => host.locationName === "home")
        ? yield* lumeHome()
        : undefined;
    const disks: Array<{ name: string; identity: string; legacyIdentity: string }> = [];
    const entries = yield* Effect.forEach(
      hosts.filter(
        (host) => isMacMachine(host) && isVirtualMachineName(host.name) && host.locationName,
      ),
      (host) =>
        Effect.gen(function* () {
          const key = machineKey(host.name);
          const managedVm = managed.find((entry) => entry.name === host.name);
          const external =
            !managed.some((entry) => machineKey(entry.name) === key) && !owned.has(key);
          if (!managedVm && !external) return;
          const unique = hosts.filter((entry) => machineKey(entry.name) === key).length === 1;
          if (!unique) return;
          const disk = yield* inspectDisk(host, storage);
          if (disk) disks.push({ name: host.name, ...disk });
          const policy = policies.find(
            (entry) => entry.name === host.name && entry.identity === disk?.identity,
          );
          const cold =
            host.os?.toLowerCase() === "macos" &&
            host.status === "stopped" &&
            host.savedState === false;
          const idle = isIdle(host.name, current) && (!managedVm || managedVm.status === "stopped");
          const trustworthy =
            disk !== undefined && Option.isSome(savedPolicies) && Option.isSome(savedAdopted);
          const cleanupAfter = cleanupDeadline(policy);
          const canCopy = trustworthy && cold && idle && !temporaryPolicy(host.name);
          const registeredInPlace = isRegisteredInPlace(host.name);
          const canSchedule =
            canCopy &&
            external &&
            !registeredInPlace &&
            policy?.policy !== "template" &&
            !hasOutdatedTemplate(host.name);
          return {
            name: host.name,
            location: host.locationName!,
            power: lumePower(host),
            ...(host.diskSize && host.diskSize.allocated > 0
              ? { allocatedBytes: host.diskSize.allocated }
              : {}),
            ...(disk ? { identity: disk.identity } : {}),
            canCopy,
            canSchedule,
            canDelete: canSchedule,
            template: policy?.policy === "template",
            ...(cleanupAfter === undefined ? {} : { cleanupAfter }),
          } satisfies VirtualMachineInventoryEntry;
        }),
      { concurrency: 4 },
    ).pipe(Effect.map((found) => found.filter((entry) => entry !== undefined)));
    return { entries, disks, storage };
  });

  const identifyLumeTarget = Effect.fn("VirtualMachineService.identifyLumeTarget")(function* (
    name: string,
    operation: string,
  ) {
    const storage = yield* lumeHome();
    if (!storage) return yield* new VirtualMachineError({ operation, reason: "inventory-changed" });
    const hosts = yield* lumeMachines();
    const candidates = hosts.filter((entry) => machineKey(entry.name) === machineKey(name));
    const host = candidates[0];
    const disk =
      candidates.length === 1 && host?.name === name && host.os?.toLowerCase() === "macos"
        ? yield* inspectDisk(host, storage)
        : undefined;
    if (!host || !disk)
      return yield* new VirtualMachineError({ operation, reason: "inventory-changed" });
    return { hosts, host, disk, storage };
  });
  const verifyTarget = Effect.fn("VirtualMachineService.verifyTarget")(function* (
    target: VirtualMachineInventoryTarget | string,
    operation: string,
  ) {
    yield* requireEnabled();
    yield* requireAdoptedRegistry;
    yield* requirePolicyRegistry;
    const [owned, managed] = yield* Effect.all([cuaOwned, managedMachines()], { concurrency: 2 });
    const name = typeof target === "string" ? target : target.name;
    const key = machineKey(name);
    const registered = managed.filter((entry) => machineKey(entry.name) === key);
    if (registered.length > 1 || (registered.length === 1 && registered[0]?.name !== name))
      return yield* new VirtualMachineError({ operation, reason: "inventory-changed" });
    const managedVm = registered[0];
    if (!managedVm && owned.has(key))
      return yield* new VirtualMachineError({ operation, reason: "protected" });
    const { hosts, host, disk, storage } = yield* identifyLumeTarget(name, operation);
    if (typeof target !== "string" && disk.identity !== target.identity)
      return yield* new VirtualMachineError({ operation, reason: "inventory-changed" });
    return {
      host,
      hosts,
      disk,
      storage,
      managedVm,
      cuaOwned: owned.has(key),
      adopted: isRegisteredInPlace(name),
      cold:
        host.status === "stopped" &&
        host.savedState === false &&
        (!managedVm || managedVm.status === "stopped"),
      idle: isIdle(name, yield* Ref.get(state)),
      policy: policies.find((entry) => entry.name === name && entry.identity === disk.identity),
    };
  });
  type Verified = Effect.Success<ReturnType<typeof verifyTarget>>;
  const registration = Effect.fn("VirtualMachineService.registration")(
    function* (name: string) {
      const file = path.join(stateDir, `${name}.json`);
      const directory = yield* fs.realPath(stateDir);
      if ((yield* fs.realPath(file)) !== path.join(directory, `${name}.json`)) return;
      const record = yield* fs
        .readFileString(file)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Registration)));
      return record.name === name ? record.created_at : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );
  // Match the exact state witnessed at creation or owner release, including saved
  // memory, without reading disk contents or depending on Lume's internal filenames.
  const fingerprint = Effect.fn("VirtualMachineService.fingerprint")(
    function* (verified: Verified) {
      const { host, storage, managedVm } = verified;
      if (
        !verified.cold &&
        !(host.savedState && lumePower(host) === "suspended" && managedVm?.status === "stopped")
      )
        return;
      const directory = path.join(storage, host.name);
      const files = (yield* fs.readDirectory(directory)).toSorted();
      if (files.length > 128) return;
      const parts = [[lumePower(host), verified.disk.identity, verified.disk.modifiedAt]];
      if (!files.includes("disk.img")) return;
      const record = path.join(yield* fs.realPath(stateDir), `${host.name}.json`);
      for (const file of [...files.map((entry) => path.join(directory, entry)), record]) {
        const stat = yield* fs.stat(file);
        if (
          stat.type !== "File" ||
          (yield* fs.realPath(file)) !== file ||
          Option.isNone(stat.ino) ||
          Option.isNone(stat.mtime) ||
          Option.isNone(stat.birthtime) ||
          Option.getOrUndefined(stat.nlink) !== 1n
        )
          return;
        parts.push([
          file,
          String(stat.ino.value),
          String(stat.size),
          +stat.mtime.value,
          +stat.birthtime.value,
        ]);
      }
      return yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(yield* encodeJson(parts)),
      );
    },
    Effect.orElseSucceed(() => undefined),
  );
  const releaseState = Effect.fn("VirtualMachineService.releaseState")(function* (
    verified: Verified,
  ) {
    const snapshot = yield* fingerprint(verified);
    if (!snapshot) return;
    // A new release invalidates earlier offers even if the guest wrote nothing.
    const reuseIdentity = Buffer.from(yield* random.randomBytes(32)).toString("hex");
    return { fingerprint: snapshot, reuseIdentity };
  });
  const verifyLease = Effect.fn("VirtualMachineService.verifyLease")(function* (
    policy: SavedPolicy,
    operation: string,
  ) {
    const verified = yield* verifyTarget(policy, operation);
    const lease = verified.policy?.provisioned;
    if (
      !lease ||
      verified.policy?.policy !== "temporary" ||
      verified.adopted ||
      !verified.managedVm ||
      verified.cuaOwned !== lease.cuaOwned ||
      policies.filter((entry) => machineKey(entry.name) === machineKey(policy.name)).length !== 1 ||
      (yield* registration(policy.name)) !== lease.registeredAt ||
      verified.host.cpuCount !== lease.cpu ||
      verified.host.memorySize !== lease.memory
    )
      return yield* new VirtualMachineError({ operation, reason: "protected" });
    return { ...verified, lease };
  });
  const released = Effect.fn("VirtualMachineService.released")(function* (
    verified: Verified & { readonly lease: Provisioned },
  ) {
    const { jobs, releasedState } = verified.lease;
    if (!verified.idle || jobs.length > 0 || !releasedState) return;
    if ((yield* fingerprint(verified)) === releasedState.fingerprint)
      return releasedState.reuseIdentity;
  });
  const hostInventory = Effect.fn("VirtualMachineService.hostInventory")(function* () {
    yield* requireEnabled();
    const managed = new Set((yield* Ref.get(state)).machines.map((machine) => machine.name));
    const machines = yield* lumeMachines();
    return {
      runningLimit: MACOS_GUEST_LIMIT,
      machines: machines.filter(isMacMachine).map((machine) => ({
        name: machine.name,
        status: machine.status,
        cpu: machine.cpuCount ?? null,
        memoryGb:
          machine.memorySize == null
            ? null
            : Math.round((machine.memorySize / 1024 ** 3) * 10) / 10,
        managed: managed.has(machine.name),
      })),
    };
  });
  const createArgs = (input: VirtualMachineProvisionInput) => [
    "sandbox",
    "create",
    MACOS_IMAGE,
    "--on",
    "local",
    "--kind",
    "vm",
    "--runtime",
    "lume",
    "--name",
    input.name,
    "--cpu",
    String(input.cpu),
    "--memory",
    `${input.memoryGb}GB`,
    "--wait",
    "desktop",
  ];
  // Apple's limit counts every macOS guest on the Mac, so name the ones holding the slots.
  const withSlotHolders = <A, R>(effect: Effect.Effect<A, VirtualMachineError, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error) => error.failure === "vm-limit",
        (error) =>
          hostInventory().pipe(
            Effect.map((host) =>
              host.machines
                .filter((machine) => !["stopped", "suspended"].includes(machine.status))
                .map((machine) => machine.name)
                .slice(0, 8),
            ),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.flatMap((runningMachines) =>
              Effect.fail(
                runningMachines.length === 0
                  ? error
                  : new VirtualMachineError({
                      operation: error.operation,
                      reason: error.reason,
                      command: error.command,
                      exitCode: error.exitCode,
                      failure: error.failure,
                      diagnosticId: error.diagnosticId,
                      runningMachines,
                    }),
              ),
            ),
          ),
      ),
    );
  /** Clones a Lume VM that Cua did not make and registers the clone; the source is never changed. */
  const cloneLumeMachine = Effect.fn("VirtualMachineService.cloneLumeMachine")(function* (
    source: {
      readonly name: string;
      readonly cpu: number | null;
      readonly memoryGb: number | null;
    },
    name: string,
    storage?: string,
  ) {
    const args = [
      "clone",
      source.name,
      name,
      ...(storage ? ["--source-storage", storage, "--dest-storage", storage] : []),
    ];
    const result = yield* runner
      .run({ command: "lume", args, timeout: "10 minutes", maxOutputBytes: 1024 * 1024 })
      .pipe(Effect.catch((cause) => failCommand("create", args, cause)));
    if (result.code !== 0) return yield* failCommand("create", args, result);
    inventoryRevision++;
    const uuid = random.uuidV4().pipe(Effect.orDie);
    const token = `${yield* uuid}${yield* uuid}`.replaceAll("-", "");
    const record = adoptedLumeRecord({
      name,
      cpu: source.cpu,
      memoryGb: source.memoryGb,
      token,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    });
    // Cua shares this folder with the guest at every start. Its guest service takes the
    // token from there, and ports.json says the guest publishes that service. The folder
    // is created only for a clone, never for its source.
    const vmm = cuaVmm(name);
    // Publish the registration last. On failure the disk is discoverable in Lume,
    // but there is no verified owner record to authorize a name-based rollback.
    yield* writePrivate(path.join(vmm, "setup"), "env-token", token).pipe(
      Effect.andThen(writePrivate(vmm, "ports.json", "[3211]")),
      Effect.andThen(encodeJson(record)),
      Effect.flatMap((contents) => writePrivate(stateDir, `${name}.json`, contents)),
      Effect.mapError(
        (cause) => new VirtualMachineError({ operation: "create", reason: "storage", cause }),
      ),
    );
  });
  /**
   * Registers a Lume VM made outside Cua under its own name, with the files a clone gets.
   * Its disk is untouched until CCode starts it; the user chose to run the original.
   */
  const adoptMachine = Effect.fn("VirtualMachineService.adopt")(function* (name: string) {
    yield* requireEnabled();
    yield* requireAdoptedRegistry;
    const { machines: managed } = yield* list();
    if (managed.some((machine) => machine.name === name)) return yield* list(true);
    const [machines, owned] = yield* Effect.all([lumeMachines(), cuaOwned], { concurrency: 2 });
    const candidates = machines.filter((machine) => machineKey(machine.name) === machineKey(name));
    const source =
      candidates.length === 1 && candidates[0]?.name === name ? candidates[0] : undefined;
    const temporary = policies.find(
      (entry) => machineKey(entry.name) === machineKey(name) && entry.policy === "temporary",
    );
    if (cloningSource === machineKey(name))
      return yield* new VirtualMachineError({ operation: "adopt", reason: "protected" });
    if (!source || !isMacMachine(source) || owned.has(machineKey(name)))
      return yield* new VirtualMachineError({ operation: "adopt", reason: "not-found" });
    if (temporary) {
      const disk = yield* inspectDisk(source, yield* lumeHome());
      if (!disk || [disk.identity, disk.legacyIdentity].includes(temporary.identity))
        return yield* new VirtualMachineError({ operation: "adopt", reason: "protected" });
    }
    yield* requireLumeAccess("adopt", managed[0]?.name);
    const vmm = cuaVmm(name);
    const tokenPath = path.join(vmm, "setup", "env-token");
    // The guest service reads its token at boot. A guest CCode suspended still holds the old one.
    const existing = (yield* fs
      .readFileString(tokenPath)
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    if (lumePower(source) !== "stopped" && !(lumePower(source) === "suspended" && existing))
      return yield* new VirtualMachineError({ operation: "adopt", reason: "source-running" });
    const uuid = random.uuidV4().pipe(Effect.orDie);
    const token = existing || `${yield* uuid}${yield* uuid}`.replaceAll("-", "");
    const record = adoptedLumeRecord({
      name,
      cpu: source.cpuCount ?? null,
      memoryGb:
        source.memorySize == null ? null : Math.round((source.memorySize / 1024 ** 3) * 10) / 10,
      token,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    });
    adopted.add(name);
    // The record goes last because it makes the VM visible to Cua and to CCode.
    yield* (
      existing ? Effect.void : writePrivate(path.join(vmm, "setup"), "env-token", token)
    ).pipe(
      Effect.andThen(writePrivate(vmm, "ports.json", "[3211]")),
      Effect.andThen(saveAdopted),
      Effect.andThen(encodeJson(record)),
      Effect.flatMap((contents) => writePrivate(stateDir, `${name}.json`, contents)),
      Effect.mapError(
        (cause) => new VirtualMachineError({ operation: "adopt", reason: "storage", cause }),
      ),
      Effect.tapError(() =>
        Effect.sync(() => adopted.delete(name)).pipe(Effect.andThen(saveAdopted), Effect.ignore),
      ),
    );
    inventoryRevision++;
    return yield* list(true);
  });
  /** Gives an adopted VM back to Lume. Its token stays, so a suspended guest can be adopted again. */
  const release = Effect.fn("VirtualMachineService.release")(function* (name: string) {
    const machine = yield* requireMachine(name);
    // Cua cannot shut a guest down, so a running one is suspended before CCode lets it go.
    if (machine.status === "running" || machine.status === "ready") yield* changePower(name, false);
    else {
      yield* disconnectGuest(name);
      guestSettings.delete(name);
    }
    yield* forget(name, undefined, "delete");
    yield* fs.remove(path.join(stateDir, `${name}.json`), { force: true }).pipe(
      Effect.andThen(Effect.sync(() => adopted.delete(name))),
      Effect.andThen(saveAdopted),
      Effect.mapError(
        (cause) => new VirtualMachineError({ operation: "delete", reason: "storage", cause }),
      ),
    );
    guests.delete(name);
    inventoryRevision++;
    yield* publish((value) => ({
      ...value,
      machines: value.machines.filter((entry) => entry.name !== name),
    }));
    yield* list(true).pipe(Effect.ignore);
  });
  /** Forgets a saved record. This never runs a delete command and never touches a VM's disk. */
  const clearRecord = Effect.fn("VirtualMachineService.clearRecord")(function* (
    policy: SavedPolicy,
    unregister: boolean,
  ) {
    // Cua lists a VM for as long as CCode's registration for it exists.
    if (unregister) {
      yield* fs.remove(path.join(stateDir, `${policy.name}.json`), { force: true }).pipe(
        Effect.andThen(
          Effect.suspend(() => (adopted.delete(policy.name) ? saveAdopted : Effect.void)),
        ),
        Effect.mapError(
          (cause) =>
            new VirtualMachineError({ operation: "inventory-policy", reason: "storage", cause }),
        ),
      );
      guests.delete(policy.name);
      guestSettings.delete(policy.name);
    }
    for (const tracked of [idleSince, goneSince, keptReasons]) tracked.delete(policy.identity);
    yield* Effect.uninterruptible(
      writePolicies(
        policies.filter(
          (entry) => entry.name !== policy.name || entry.identity !== policy.identity,
        ),
      ),
    );
  });
  /** Clears a temporary VM's record once two sweeps in a row prove that its files are gone. */
  const retireGone = Effect.fn("VirtualMachineService.retireGone")(function* (
    target: VirtualMachineInventoryTarget,
  ) {
    const policy = policies.find(
      (entry) => entry.name === target.name && entry.identity === target.identity,
    );
    if (policy?.policy !== "temporary" || (yield* verifyMissingFiles(policy)) !== "gone") {
      goneSince.delete(target.identity);
      return false;
    }
    const now = yield* Clock.currentTimeMillis;
    const since = goneSince.get(policy.identity) ?? now;
    goneSince.set(policy.identity, since);
    if (now - since < SWEEP_MS) return true;
    // Someone may have registered another VM under this name since.
    const registeredAt = policy.provisioned?.registeredAt;
    const ours = registeredAt !== undefined && (yield* registration(policy.name)) === registeredAt;
    yield* clearRecord(policy, ours);
    yield* Effect.logInfo("Cleared the record of a VM whose files are gone", {
      name: policy.name,
    });
    yield* list(true).pipe(Effect.ignore);
    return true;
  });
  const setPolicy = Effect.fn("VirtualMachineService.setPolicy")(function* (
    input: VirtualMachinePolicyInput,
  ) {
    if (input.policy === "keep") {
      yield* requirePolicyRegistry;
      const kept = policies.find(
        (entry) => entry.name === input.name && entry.identity === input.identity,
      );
      if (!kept) return;
      const managed = temporaryPolicy(input.name);
      const missing = yield* verifyMissingFiles(kept);
      // No refresh here: it can rewrite saved records, and a refusal must change nothing.
      if (input.filesMissing && !missing)
        return yield* new VirtualMachineError({
          operation: "remove-record",
          reason: (yield* Ref.get(state)).enabled ? "inventory-changed" : "disabled",
        });
      yield* clearRecord(kept, missing !== undefined);
      if (managed || missing) yield* list(true).pipe(Effect.ignore);
      return;
    }
    const verified = yield* verifyTarget(input, "set-policy");
    if (
      !verified.cold ||
      !verified.idle ||
      (input.policy === "temporary" &&
        (verified.managedVm ||
          verified.adopted ||
          verified.policy?.policy === "template" ||
          hasOutdatedTemplate(input.name)))
    )
      return yield* new VirtualMachineError({ operation: "set-policy", reason: "protected" });
    // This also replaces a schedule saved for an earlier disk with this name.
    const next = policies.filter(
      (entry) =>
        entry.name !== input.name ||
        (entry.identity !== input.identity &&
          (entry.policy === "template" || entry.provisioned !== undefined)),
    );
    if (input.policy === "template") {
      next.push({
        name: input.name,
        identity: input.identity,
        policy: "template",
        stableIdentity: true,
      });
    } else {
      const now = yield* Clock.currentTimeMillis;
      next.push({
        name: input.name,
        identity: input.identity,
        policy: "temporary",
        stableIdentity: true,
        cleanupAfter: now + RETENTION_MS,
      });
    }
    idleSince.delete(input.identity);
    yield* Effect.uninterruptible(writePolicies(next));
    yield* list(true).pipe(Effect.ignore);
  });

  const removeFromInventory = Effect.fn("VirtualMachineService.removeFromInventory")(function* (
    target: VirtualMachineInventoryTarget,
    automatic = false,
  ) {
    const policy = policies.find(
      (entry) => entry.identity === target.identity && entry.name === target.name,
    );
    const managed =
      automatic && policy?.provisioned ? yield* verifyLease(policy, "delete") : undefined;
    const verified = managed ?? (yield* verifyTarget(target, "delete"));
    if (
      (managed
        ? !(yield* released(managed))
        : !verified.cold || verified.managedVm || verified.policy?.provisioned) ||
      !verified.idle ||
      verified.adopted ||
      verified.policy?.policy === "template" ||
      hasOutdatedTemplate(target.name)
    ) {
      idleSince.delete(target.identity);
      return yield* new VirtualMachineError({ operation: "delete", reason: "protected" });
    }
    if (automatic) {
      const deadline = cleanupDeadline(verified.policy);
      if (verified.policy?.policy !== "temporary" || deadline === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      if (managed && (reservedUntil.get(managed.lease) ?? 0) > now) return;
      const since = idleSince.get(target.identity) ?? now;
      idleSince.set(target.identity, since);
      if (
        now <
        Math.max(deadline, since + CLEANUP_IDLE_MS, verified.disk.modifiedAt + CLEANUP_IDLE_MS)
      )
        return;
    }
    if (managed) return yield* changePower(target.name, true, managed);
    const args = ["delete", target.name, "--storage", verified.storage, "--force"];
    const result = yield* runner
      .run({ command: "lume", args, timeout: "2 minutes", maxOutputBytes: 1024 * 1024 })
      .pipe(Effect.catch((cause) => failCommand("delete", args, cause)));
    if (result.code !== 0) return yield* failCommand("delete", args, result);
    inventoryRevision++;
    yield* publish((value) => ({
      ...value,
      external: value.external?.filter((entry) => entry.name !== target.name) ?? [],
      inventory: value.inventory?.filter((entry) => entry.name !== target.name) ?? [],
    }));
    idleSince.delete(target.identity);
    yield* writePolicies(policies.filter((entry) => entry.identity !== target.identity)).pipe(
      Effect.catch((error) => Effect.logWarning("Could not clear VM policy after deletion", error)),
    );
    yield* list(true).pipe(Effect.ignore);
  });

  const registerTemporary = Effect.fn("VirtualMachineService.registerTemporary")(function* (
    name: string,
    threadId: ThreadId,
    source: string,
    storage: string,
    startedAt: number,
  ) {
    const verified = yield* verifyTarget(name, "create");
    const { disk, host } = verified;
    const now = yield* Clock.currentTimeMillis;
    const registeredAt = yield* registration(name);
    if (
      !registeredAt ||
      !(Date.parse(registeredAt) >= startedAt - 1000 && Date.parse(registeredAt) <= now + 1000) ||
      verified.storage !== storage ||
      !verified.managedVm ||
      verified.adopted ||
      host.cpuCount == null ||
      host.memorySize == null ||
      policies.some((entry) => machineKey(entry.name) === machineKey(name))
    )
      return yield* new VirtualMachineError({
        operation: "temporary-registration",
        reason: "protected",
      });
    const releasedState = verified.cold ? yield* releaseState(verified) : undefined;
    yield* Effect.uninterruptible(
      writePolicies([
        ...policies,
        {
          name,
          identity: disk.identity,
          policy: "temporary",
          stableIdentity: true,
          provisioned: {
            cleanupAfter: now + TEMPORARY_MS,
            threadId,
            source,
            registeredAt,
            cuaOwned: verified.cuaOwned,
            cpu: host.cpuCount,
            memory: host.memorySize,
            jobs: [],
            ...(releasedState ? { releasedState } : {}),
          },
        },
      ]),
    );
  });

  const create = Effect.fn("VirtualMachineService.create")(function* (
    input: VirtualMachineProvisionInput,
  ) {
    yield* requireEnabled();
    const current = yield* list();
    if (!current.available)
      return yield* new VirtualMachineError({ operation: "create", reason: "unavailable" });
    if (current.operations.some((operation) => operation.status === "creating")) {
      return yield* new VirtualMachineError({ operation: "create", reason: "busy" });
    }
    if (input.source && input.from)
      return yield* new VirtualMachineError({ operation: "create", reason: "inventory-changed" });
    const from = input.source?.name ?? input.from;
    const owner = from && input.mode !== "keep" ? input.threadId : undefined;
    const key = machineKey(input.name);
    if (input.threadId) yield* requirePolicyRegistry;
    if (from && temporaryPolicy(from))
      return yield* new VirtualMachineError({ operation: "temporary-owner", reason: "protected" });
    let lumeSource: VirtualMachineHostInventory["machines"][number] | undefined;
    let hosts: ReadonlyArray<LumeMachine> | undefined;
    let sourceStorage: string | undefined;
    let sourceKey: string | undefined;
    if (from && (input.source || owner)) {
      const verified = yield* verifyTarget(input.source ?? from, "create");
      if (verified.host.savedState || verified.host.status === "suspended")
        return yield* new VirtualMachineError({
          operation: "clone-saved-state",
          reason: "source-running",
        });
      if (
        !verified.cold ||
        !verified.idle ||
        (input.source?.kind === "template" && verified.policy?.policy !== "template")
      )
        return yield* new VirtualMachineError({ operation: "create", reason: "protected" });
      const { host } = verified;
      hosts = verified.hosts;
      sourceStorage = verified.storage;
      sourceKey = `${verified.disk.identity}:${verified.disk.modifiedAt}:${host.cpuCount}:${host.memorySize}`;
      if (input.source || !verified.managedVm)
        lumeSource = {
          name: host.name,
          status: host.status,
          cpu: host.cpuCount ?? null,
          memoryGb: host.memorySize == null ? null : host.memorySize / 1024 ** 3,
          managed: verified.managedVm !== undefined,
        };
    }
    if (from !== undefined) {
      hosts ??= yield* lumeMachines();
      const candidates = hosts.filter((machine) => machineKey(machine.name) === machineKey(from));
      if (candidates.length > 1)
        return yield* new VirtualMachineError({ operation: "create", reason: "inventory-changed" });
      if (!input.source && !owner) {
        const source = current.machines.find((machine) => machine.name === from);
        const host = candidates[0]?.name === from ? candidates[0] : undefined;
        // Cua reports suspended VMs as stopped. Forking a registered Lume image restores
        // its live network state behind a new Cua gateway, even for forks of forks.
        if (host && (host.savedState || host.status === "suspended")) {
          const registeredLume =
            !source ||
            (yield* fs
              .readFileString(path.join(stateDir, `${from}.json`))
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(LumeImageRecord)), Effect.isSuccess));
          if (registeredLume)
            return yield* new VirtualMachineError({
              operation: "clone-saved-state",
              reason: "source-running",
            });
        }
        if (!source && host && isMacMachine(host)) {
          lumeSource = {
            name: host.name,
            status: host.status,
            cpu: host.cpuCount ?? null,
            memoryGb: host.memorySize == null ? null : host.memorySize / 1024 ** 3,
            managed: false,
          };
        }
        const status = source?.status ?? lumeSource?.status;
        if (status === undefined)
          return yield* new VirtualMachineError({ operation: "create", reason: "not-found" });
        if (status !== "stopped" || !isIdle(from, current))
          return yield* new VirtualMachineError({ operation: "create", reason: "source-running" });
      }
    }
    if (owner && hosts && sourceKey && sourceStorage) {
      const copies = policies.filter((policy) => policy.provisioned);
      if (input.mode !== "clean") {
        for (const policy of copies) {
          if (policy.provisioned?.threadId !== owner || policy.provisioned.source !== sourceKey)
            continue;
          const verified = yield* verifyLease(policy, "reuse").pipe(Effect.option);
          if (Option.isNone(verified)) continue;
          const reuseIdentity = yield* released(verified.value);
          if (!reuseIdentity) continue;
          idleSince.delete(policy.identity);
          return yield* new VirtualMachineError({
            operation: "create",
            reason: "reuse-available",
            reusable: { name: policy.name, identity: policy.identity, reuseIdentity },
          });
        }
      }
      if (copies.length >= TEMPORARY_VM_LIMIT) {
        const present: Array<string> = [];
        for (const policy of copies)
          if ((yield* findMissingFiles(policy, hosts, sourceStorage)) !== "gone")
            present.push(policy.name);
        if (present.length >= TEMPORARY_VM_LIMIT)
          return yield* new VirtualMachineError({
            operation: "create",
            reason: "temporary-limit",
            temporaryMachines: present.slice(0, 8),
          });
      }
      if (
        isRegisteredInPlace(input.name) ||
        policies.some((entry) => machineKey(entry.name) === key) ||
        (yield* cuaOwned).has(key)
      )
        return yield* new VirtualMachineError({ operation: "create", reason: "inventory-changed" });
      for (const file of [
        path.join(sourceStorage, input.name),
        cuaVmm(input.name),
        path.join(stateDir, `${input.name}.json`),
      ]) {
        if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true)))
          return yield* new VirtualMachineError({ operation: "create", reason: "already-exists" });
      }
    }
    if (
      temporaryPolicy(input.name) ||
      current.machines.some((entry) => machineKey(entry.name) === key) ||
      hosts?.some((entry) => machineKey(entry.name) === key)
    )
      return yield* new VirtualMachineError({ operation: "create", reason: "already-exists" });
    const known = current.machines[0]?.name;
    // Checked before anything changes: a copy made now could not be opened.
    yield* requireLumeAccess("create", known);
    const startedAt = yield* Clock.currentTimeMillis;
    // A VM adopted under this name was deleted outside CCode; the new one is CCode's to delete.
    if (adopted.delete(input.name))
      yield* saveAdopted.pipe(
        Effect.mapError(
          (cause) => new VirtualMachineError({ operation: "create", reason: "storage", cause }),
        ),
      );
    if (from !== undefined) cloningSource = machineKey(from);
    yield* publish((value) => ({
      ...value,
      operations: [
        ...value.operations.filter((operation) => operation.name !== input.name),
        { name: input.name, status: "creating", error: null, ...(from ? { input } : {}) },
      ],
    }));
    // A fork restores the source's saved memory, so a clone of a suspended VM resumes its desktop.
    const command =
      from === undefined
        ? run("create", createArgs(input), { timeout: "60 minutes" })
        : lumeSource
          ? cloneLumeMachine(lumeSource, input.name, sourceStorage)
          : run("create", ["sandbox", "fork", `local:${from}`, input.name], {
              timeout: "10 minutes",
            });
    yield* withSlotHolders(command).pipe(
      Effect.andThen(
        owner && sourceStorage && sourceKey
          ? TxReentrantLock.withWriteLock(
              configurationLock,
              registerTemporary(input.name, owner, sourceKey, sourceStorage, startedAt),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new VirtualMachineError({
                    operation: "temporary-registration",
                    reason: "protected",
                    cause,
                  }),
              ),
            )
          : Effect.void,
      ),
      Effect.ensuring(
        Effect.sync(() => {
          cloningSource = undefined;
        }),
      ),
      Effect.andThen(() =>
        list(true).pipe(
          // Provisioning reached the desktop. A failed refresh must not offer creation again.
          Effect.catch(() =>
            publish((value) => ({
              ...value,
              machines: [
                ...value.machines.filter((machine) => machine.name !== input.name),
                { name: input.name, status: "ready" },
              ],
            })),
          ),
        ),
      ),
      // With no earlier VM to ask about, only the new one can show a refusal. It is kept.
      Effect.andThen(known === undefined ? requireLumeAccess("create", input.name) : Effect.void),
      Effect.andThen(
        publish((value) => ({
          ...value,
          operations: value.operations.filter((operation) => operation.name !== input.name),
        })),
      ),
      Effect.catch((error) =>
        publish((value) => ({
          ...value,
          operations: value.operations.map((operation) =>
            operation.name === input.name
              ? {
                  ...operation,
                  status: "failed",
                  error: error.message,
                  ...(error.lumeRefused ? { lumeRefused: true } : {}),
                }
              : operation,
          ),
        })),
      ),
      Effect.forkIn(scope),
    );
  });

  const requestViewer = Effect.fn("VirtualMachineService.requestViewer")(function* (name: string) {
    // `cua sandbox view` reads the Space's clipboard setting from a listing that waits 30s
    // for Cua's daemon, which embedded mode never starts. This mints the same ticket directly.
    const guest = yield* guestEnvironment(name);
    const origin = yield* Effect.try({
      try: () => new URL("/", guest.url),
      catch: (cause) =>
        new VirtualMachineError({ operation: "viewer", reason: "invalid-response", cause }),
    });
    const token = guest.headers["x-cua-env-authorization"]?.replace(/^Bearer /, "");
    if (origin.protocol !== "http:" || origin.username || origin.password || !token)
      return yield* new VirtualMachineError({ operation: "viewer", reason: "invalid-response" });
    // Cua's own defaults for a local Space with no clipboard setting.
    const minted = yield* run(
      "viewer",
      [
        "spacesd",
        "call",
        origin.toString(),
        "SystemService/CreateViewerTicket",
        '{"ttl":"3600s","policy":"SESSION_POLICY_ALLOW_ACTIVATION","clipboard":true,"filesRoot":"~"}',
      ],
      { env: { CUA_ENV_TOKEN: token }, allowFailure: true },
    );
    // cua-spacesd is still booting, or the guest restarted with a new token.
    if (minted.code !== 0) {
      guestSettings.delete(name);
      return null;
    }
    const ticket = yield* decode(ViewerTicket, minted.stdout);
    const url = new URL(`${ticket.viewerPath}&clipboard=view`, origin);
    const expiresAt = Date.parse(ticket.expiresAt);
    if (
      url.origin !== origin.origin ||
      !url.pathname.endsWith("/viewer/") ||
      !new URLSearchParams(url.hash.slice(1)).get("ticket") ||
      !Number.isFinite(expiresAt)
    )
      return yield* new VirtualMachineError({ operation: "viewer", reason: "invalid-response" });
    return { url, expiresAt };
  });
  // The loopback proxy can return just EOF to spacesd. Only consider new gateway
  // entries for the guest service, never output from an earlier boot or another port.
  const gatewayRouteFailed = Effect.fn("VirtualMachineService.gatewayRouteFailed")(
    function* (log: string, start: bigint) {
      const file = yield* fs.open(log);
      const { size } = yield* file.stat;
      if (size <= start) return false;
      yield* file.seek(size - start > 4096n ? size - 4096n : start, "start");
      const bytes = yield* file.readAlloc(4096);
      if (Option.isNone(bytes)) return false;
      const latest = new TextDecoder()
        .decode(bytes.value)
        .split("\n")
        .findLast((line) => line.includes(':3211":'));
      return latest?.endsWith(": no route to host") ?? false;
    },
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  );
  const open = Effect.fn("VirtualMachineService.open")(function* (
    input: VirtualMachineOpenRequest,
    agentLeaseId?: string,
  ) {
    const machine = yield* requireMachine(input.name);
    // Opens from other threads share the VM, but only one may start it.
    const resume = withKeyLock(
      `start:${input.name}`,
      withSlotHolders(
        run("start", ["sandbox", "resume", `local:${input.name}`], { timeout: "5 minutes" }),
      ),
    ).pipe(
      Effect.tap(() => setLumeRefused(false)),
      Effect.ensuring(Effect.sync(() => guestSettings.delete(input.name))),
    );
    // Resume takes seconds even for a running guest, so a guest listed as running tries its
    // desktop first. The listing can be stale after a host restart; resume settles it then.
    const listedRunning = machine.status === "running" || machine.status === "ready";
    const ready = listedRunning
      ? yield* requestViewer(input.name).pipe(Effect.orElseSucceed(() => null))
      : null;
    if (input.renew && !ready)
      return yield* new VirtualMachineError({ operation: "viewer", reason: "not-open" });
    const log = path.join(cuaVmm(input.name), "netgw.log");
    const start =
      ready === null
        ? yield* fs.stat(log).pipe(
            Effect.map((info) => info.size),
            Effect.orElseSucceed(() => 0n),
          )
        : 0n;
    if (ready === null) yield* resume;
    const viewer =
      ready ??
      (yield* requestViewer(input.name).pipe(
        Effect.repeat({ schedule: Schedule.spaced("2 seconds"), while: (reply) => reply === null }),
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () =>
            gatewayRouteFailed(log, start).pipe(
              Effect.flatMap((routeFailed) =>
                Effect.fail(
                  new VirtualMachineError({
                    operation: "desktop-startup",
                    reason: "command-failed",
                    failure: routeFailed ? "guest-route" : "timeout",
                  }),
                ),
              ),
            ),
        }),
      ));
    if (viewer === null)
      return yield* new VirtualMachineError({ operation: "viewer", reason: "invalid-response" });
    const { url } = viewer;
    const id = yield* random.uuidV4().pipe(Effect.orDie);
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = Math.min(viewer.expiresAt, now + 3_600_000);
    for (const [key, lease] of leases) if (lease.expiresAt <= now) leases.delete(key);
    if (leases.size >= 64) leases.delete(leases.keys().next().value!);
    // A lease is issued only by the operate-scoped open RPC. Its guest viewer
    // ticket authorizes input and files without exposing the guest's root token.
    // This also works for remote clients whose environment auth uses DPoP.
    leases.set(id, {
      name: input.name,
      threadId: input.threadId,
      origin: new URL("../", url).toString(),
      expiresAt,
    });
    closures.delete(sessionKey(input.threadId, input.name));
    const session = { name: input.name, threadId: input.threadId };
    const previous = (yield* Ref.get(state)).sessions.find(
      (entry) => entry.name === input.name && entry.threadId === input.threadId,
    );
    const previousLease = previous && sessionLeases.get(previous);
    const leaseId = input.renew ? previousLease : agentLeaseId;
    if (leaseId && (!previous || previousLease === leaseId)) sessionLeases.set(session, leaseId);
    yield* publish((value) => ({
      ...value,
      ...(value.inventory
        ? {
            inventory: value.inventory.map((entry) =>
              entry.name === input.name
                ? {
                    ...entry,
                    power: "running",
                    canCopy: false,
                    canSchedule: false,
                    canDelete: false,
                  }
                : entry,
            ),
          }
        : {}),
      machines: value.machines.map((machine) =>
        machine.name === input.name ? { ...machine, status: "ready" } : machine,
      ),
      sessions: [
        ...value.sessions.filter(
          (session) => session.threadId !== input.threadId || session.name !== input.name,
        ),
        session,
      ],
      closedSessions: (value.closedSessions ?? []).filter(
        (session) => session.threadId !== input.threadId || session.name !== input.name,
      ),
    }));
    return {
      name: input.name,
      viewerPath: `${VM_VIEWER_PREFIX}/${id}/viewer/${url.hash}`,
      expiresInMs: expiresAt - now,
    };
  });
  const changePower = Effect.fn("VirtualMachineService.changePower")(function* (
    name: string,
    remove: boolean,
    verifiedForCleanup?: Verified,
  ) {
    if (!verifiedForCleanup) yield* requireMachine(name);
    yield* disconnectGuest(name);
    guestSettings.delete(name);
    yield* run(
      remove ? "delete" : "stop",
      ["sandbox", remove ? "rm" : "suspend", `local:${name}`, ...(remove ? ["--force"] : [])],
      { timeout: "5 minutes" },
    );
    yield* forget(name, undefined, remove ? "delete" : "suspend");
    // An Xcode install survives a suspend, so only a deleted guest is probed again.
    if (remove) {
      guests.delete(name);
      const policy = temporaryPolicy(name);
      if (policy) {
        idleSince.delete(policy.identity);
        yield* leaseWrites
          .withPermits(1)(
            Effect.suspend(() =>
              writePolicies(policies.filter((entry) => entry.identity !== policy.identity)),
            ),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not clear VM policy after deletion", error),
            ),
          );
      }
    }
    yield* publish((value) => ({
      ...value,
      ...(value.inventory
        ? {
            inventory: remove
              ? value.inventory.filter((entry) => entry.name !== name)
              : value.inventory.map((entry) =>
                  entry.name === name
                    ? {
                        ...entry,
                        power: "suspended",
                        canCopy: false,
                        canSchedule: false,
                        canDelete: false,
                      }
                    : entry,
                ),
          }
        : {}),
      machines: remove
        ? value.machines.filter((machine) => machine.name !== name)
        : value.machines.map((machine) =>
            machine.name === name ? { ...machine, status: "stopped" } : machine,
          ),
    }));
    // The power command succeeded; an inventory failure must not report it as failed.
    yield* list().pipe(Effect.ignore);
  });
  const screenshot = Effect.fn("VirtualMachineService.screenshot")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    yield* requireOpen(threadId, name);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const temp = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-vm-screen-" })
          .pipe(
            Effect.mapError(
              (cause) =>
                new VirtualMachineError({ operation: "screenshot", reason: "storage", cause }),
            ),
          );
        const output = path.join(temp, "screen.png");
        yield* run("screenshot", ["sandbox", "screenshot", `local:${name}`, "--output", output]);
        const data = yield* fs
          .readFile(output)
          .pipe(
            Effect.mapError(
              (cause) =>
                new VirtualMachineError({ operation: "screenshot", reason: "storage", cause }),
            ),
          );
        const png = Buffer.from(data);
        if (
          png.length < 24 ||
          png.length > 16 * 1024 * 1024 ||
          png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
        )
          return yield* new VirtualMachineError({
            operation: "screenshot",
            reason: "invalid-response",
          });
        return {
          name,
          screenshot: {
            mimeType: "image/png" as const,
            data: png.toString("base64"),
            width: png.readUInt32BE(16),
            height: png.readUInt32BE(20),
          },
        };
      }),
    );
  });
  const guestShell = Effect.fn("VirtualMachineService.guestShell")(function* (
    name: string,
    command: string,
    timeoutSeconds: number,
    cwd?: string,
  ) {
    // The command is one argv element after `--`, so a leading hyphen is never a Cua option.
    // Cua executes it in the guest shell; the server never interpolates it into a host shell.
    // Cua's own default limit is shorter than ours, so the limit is always passed.
    const result = yield* run(
      "exec",
      [
        "sandbox",
        "exec",
        `local:${name}`,
        "--timeout",
        String(timeoutSeconds),
        ...(cwd ? ["--cwd", cwd] : []),
        "--",
        command,
      ],
      { allowFailure: true, timeout: `${timeoutSeconds + 30} seconds` },
    );
    return yield* decode(ExecReply, result.stdout);
  });
  /** Resolves a workspace-relative path and refuses one that leaves the workspace. */
  const workspacePath = Effect.fn("VirtualMachineService.workspacePath")(function* (
    operation: string,
    threadId: ThreadId,
    relativePath: string,
    target: "existing-file" | "new-file",
  ) {
    const storage = (cause: unknown) =>
      new VirtualMachineError({ operation, reason: "storage", cause });
    const outside = new VirtualMachineError({ operation, reason: "not-found" });
    const workspace = yield* threadWorkspaceRoot(threadId);
    if (!workspace || path.isAbsolute(relativePath)) return yield* outside;
    const rootPath = yield* fs.realPath(workspace).pipe(Effect.mapError(storage));
    const requested = path.resolve(rootPath, relativePath);
    // A new file has no real path yet; its directory must exist and stay inside the workspace.
    const resolved =
      target === "existing-file"
        ? yield* fs.realPath(requested).pipe(Effect.mapError(storage))
        : path.join(
            yield* fs.realPath(path.dirname(requested)).pipe(Effect.mapError(storage)),
            path.basename(requested),
          );
    const relative = path.relative(rootPath, resolved);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return yield* outside;
    // Replacing a regular file is allowed; a symlink already there could point anywhere.
    // This runs before the stat, which follows a dangling link and reports it missing.
    if (target === "new-file" && Option.isSome(yield* fs.readLink(resolved).pipe(Effect.option)))
      return yield* outside;
    const stat = yield* fs.stat(resolved).pipe(
      Effect.map((info) => info.type),
      Effect.catch((cause) =>
        target === "new-file" && cause.reason._tag === "NotFound"
          ? Effect.succeed("Missing" as const)
          : Effect.fail(storage(cause)),
      ),
    );
    if (stat !== "File" && (target === "existing-file" || stat !== "Missing"))
      return yield* outside;
    return resolved;
  });
  const otherSessions = Effect.fn("VirtualMachineService.otherSessions")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    return (yield* Ref.get(state)).sessions.filter(
      (session) => session.name === name && session.threadId !== threadId,
    ).length;
  });
  const sweepExpired = Effect.fn("VirtualMachineService.sweepExpired")(function* () {
    if (!(yield* Ref.get(state)).enabled || Option.isNone(savedPolicies)) {
      idleSince.clear();
      return;
    }
    // Saved identities are updated by a full listing, so do not wait for a client to ask for one.
    // A client that shows Lume's refusal must also see it end.
    if (
      (policies.length > 0 && publishedExternalRequest === 0) ||
      (watchers > 0 && (yield* Ref.get(state)).lumeRefused)
    )
      yield* list(true).pipe(Effect.ignore);
    const now = yield* Clock.currentTimeMillis;
    for (const policy of policies) {
      if (policy.policy !== "temporary") continue;
      const files = yield* fs
        .exists(path.join(homeDirectory, ".lume", policy.name))
        .pipe(Effect.orElseSucceed(() => true));
      if (files) goneSince.delete(policy.identity);
      else {
        const gone = yield* TxReentrantLock.withWriteLock(
          configurationLock,
          retireGone(policy),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clear a leftover VM record", error).pipe(Effect.as(true)),
          ),
        );
        if (gone) continue;
      }
      const deadline = cleanupDeadline(policy);
      if (deadline === undefined || now < deadline - CLEANUP_IDLE_MS) continue;
      yield* TxReentrantLock.withWriteLock(
        configurationLock,
        removeFromInventory(policy, true),
      ).pipe(
        Effect.catch((error) => {
          idleSince.delete(policy.identity);
          if (error.reason !== "protected" && error.reason !== "inventory-changed")
            return Effect.logWarning("VM automatic cleanup paused", error);
          // The sweep repeats, so log a kept VM once for each reason.
          if (keptReasons.get(policy.identity) === error.reason) return Effect.void;
          keptReasons.set(policy.identity, error.reason);
          return Effect.logInfo("VM automatic cleanup kept a VM", {
            name: policy.name,
            reason: error.reason,
            detail: error.message,
          });
        }),
      );
    }
  });
  if (platform === "darwin" && arch === "arm64")
    yield* sweepExpired().pipe(
      Effect.repeat(Schedule.spaced(SWEEP_MS)),
      Effect.delay(SWEEP_MS),
      Effect.forkIn(scope),
    );

  return VirtualMachineService.of({
    state: Ref.get(state),
    reserve: Effect.fn("VirtualMachineService.reserve")(function* (name, threadId, expiresAt) {
      return yield* withMachine(
        name,
        Effect.gen(function* () {
          const current = yield* Ref.get(state);
          if (
            !current.machines.some((machine) => machine.name === name) ||
            current.sessions.some(
              (session) => session.name === name && session.threadId !== threadId,
            )
          )
            return false;
          const policy = temporaryPolicy(name);
          if (policy?.provisioned) {
            if (policy.name !== name || policy.provisioned.threadId !== threadId) return false;
            reservedUntil.set(policy.provisioned, expiresAt);
          }
          return true;
        }),
        { exclusive: true },
      );
    }),
    sweepExpired: sweepExpired(),
    subscribe: PubSub.subscribe(changes).pipe(
      Effect.tap(() =>
        Effect.acquireRelease(
          Effect.sync(() => watchers++),
          () => Effect.sync(() => watchers--),
        ),
      ),
    ),
    list: list(true),
    // Lock wrappers keep the named operation spans without adding another span.
    configure: Effect.fnUntraced(function* (enabled) {
      return yield* TxReentrantLock.withWriteLock(configurationLock, configure(enabled));
    }),
    create: Effect.fnUntraced(function* (input) {
      return yield* TxReentrantLock.withWriteLock(configurationLock, create(input));
    }),
    open: Effect.fnUntraced(function* (input, agentLeaseId) {
      return yield* withMachine(
        input.name,
        Effect.gen(function* () {
          if (
            cloningSource === machineKey(input.name) ||
            (yield* Ref.get(state)).operations.some(
              (entry) =>
                machineKey(entry.name) === machineKey(input.name) && entry.status === "creating",
            )
          )
            return yield* new VirtualMachineError({ operation: "open", reason: "busy" });
          yield* requirePolicyRegistry;
          if (input.renew) yield* requireOpen(input.threadId, input.name);
          const policy = temporaryPolicy(input.name);
          if (
            input.reuseIdentity !== undefined &&
            policy?.provisioned?.releasedState?.reuseIdentity !== input.reuseIdentity
          )
            return yield* new VirtualMachineError({
              operation: "open",
              reason: "inventory-changed",
            });
          if (policy) {
            if (policy.provisioned?.threadId !== input.threadId || policy.name !== input.name)
              return yield* new VirtualMachineError({
                operation: "temporary-owner",
                reason: "protected",
              });
            const verified = yield* verifyLease(policy, "open");
            if (verified.lease.releasedState !== undefined && !(yield* released(verified)))
              return yield* new VirtualMachineError({
                operation: "open",
                reason: "inventory-changed",
              });
            // A failed start would discard the release and leave this VM kept for good.
            if (!input.renew && verified.lease.releasedState !== undefined)
              yield* requireLumeAccess("open", input.name);
            if (!input.renew)
              yield* updateLease(input.name, ({ releasedState: _previous, ...lease }) => lease);
          }
          for (const policy of policies)
            if (policy.name === input.name) idleSince.delete(policy.identity);
          return yield* open(input, agentLeaseId);
        }),
        { threadId: input.threadId },
      );
    }),
    close: Effect.fnUntraced(function* (input, expectedLeaseId) {
      yield* withMachine(
        input.name,
        Effect.gen(function* () {
          if (
            expectedLeaseId !== undefined &&
            !(yield* Ref.get(state)).sessions.some(
              (entry) =>
                entry.threadId === input.threadId &&
                entry.name === input.name &&
                sessionLeases.get(entry) === expectedLeaseId,
            )
          )
            return;
          yield* forget(input.name, input.threadId, "close");
        }),
        {
          threadId: input.threadId,
        },
      );
    }),
    stop: Effect.fnUntraced(function* (name, options) {
      const forThread = options?.forThread;
      yield* withMachine(
        name,
        Effect.gen(function* () {
          if (cloningSource === machineKey(name))
            return yield* new VirtualMachineError({ operation: "stop", reason: "busy" });
          const otherThreads = forThread === undefined ? 0 : yield* otherSessions(forThread, name);
          if (otherThreads > 0)
            return yield* new VirtualMachineError({
              operation: "stop",
              reason: "shared",
              otherThreads,
            });
          // Bulk shutdown selected this VM before waiting for devices to close.
          if (forThread && options?.preserve) yield* requireOpen(forThread, name);
          if (forThread) yield* requirePolicyRegistry;
          const policy = temporaryPolicy(name);
          if (policy && forThread && policy.provisioned?.threadId !== forThread)
            return yield* new VirtualMachineError({
              operation: "temporary-owner",
              reason: "protected",
            });
          if (!policy || !forThread || options?.preserve) {
            if (options?.releaseIdentity !== undefined)
              return yield* new VirtualMachineError({ operation: "release", reason: "protected" });
            if (policy) yield* verifyLease(policy, "stop");
            return yield* changePower(name, false);
          }
          const before = yield* verifyLease(policy, "stop");
          yield* requireOpen(forThread, name);
          if (
            (options?.releaseIdentity !== undefined &&
              before.disk.identity !== options.releaseIdentity) ||
            before.host.status !== "running" ||
            before.lease.jobs.length
          )
            return yield* new VirtualMachineError({ operation: "release", reason: "protected" });
          yield* changePower(name, false);
          const after = yield* verifyLease(policy, "stop").pipe(Effect.option);
          if (Option.isSome(after) && after.value.idle) {
            const releasedState = yield* releaseState(after.value);
            if (releasedState)
              return yield* updateLease(name, (lease) => ({ ...lease, releasedState }));
          }
          return yield* new VirtualMachineError({
            operation: "release-unverified",
            reason: "protected",
          });
        }),
        { exclusive: true },
      );
    }),
    remove: Effect.fnUntraced(function* (name, options) {
      yield* withMachine(
        name,
        Effect.gen(function* () {
          yield* requireAdoptedRegistry;
          if (cloningSource === machineKey(name))
            return yield* new VirtualMachineError({ operation: "delete", reason: "busy" });
          if (
            options?.forThread !== undefined &&
            (yield* otherSessions(options.forThread, name)) > 0
          )
            return yield* new VirtualMachineError({ operation: "delete", reason: "protected" });
          const forThread = options?.forThread;
          const policy = temporaryPolicy(name);
          if (policy) {
            if (forThread && policy.provisioned?.threadId !== forThread)
              return yield* new VirtualMachineError({
                operation: "temporary-owner",
                reason: "protected",
              });
            const verified = yield* verifyLease(policy, "delete");
            if (forThread && !(yield* released(verified)))
              return yield* new VirtualMachineError({ operation: "delete", reason: "protected" });
          }
          if (adopted.has(name)) return yield* release(name);
          yield* requirePolicyRegistry;
          if (
            policies.some(
              (entry) => machineKey(entry.name) === machineKey(name) && entry.policy === "template",
            )
          )
            return yield* new VirtualMachineError({ operation: "delete", reason: "protected" });
          yield* changePower(name, true);
        }),
        { exclusive: true },
      );
    }),
    removeExternal: Effect.fnUntraced(function* (input) {
      yield* TxReentrantLock.withWriteLock(configurationLock, removeFromInventory(input));
    }),
    setPolicy: Effect.fnUntraced(function* (input) {
      yield* TxReentrantLock.withWriteLock(configurationLock, setPolicy(input));
    }),
    adopt: Effect.fnUntraced(function* (name) {
      return yield* TxReentrantLock.withWriteLock(configurationLock, adoptMachine(name));
    }),
    dismiss: Effect.fn("VirtualMachineService.dismiss")(function* (name) {
      yield* requireEnabled();
      if (
        (yield* Ref.get(state)).operations.some(
          (entry) => entry.name === name && entry.status === "creating",
        )
      )
        return yield* new VirtualMachineError({ operation: "dismiss", reason: "busy" });
      yield* publish((value) => ({
        ...value,
        operations: value.operations.filter((entry) => entry.name !== name),
      }));
    }),
    exec: Effect.fn("VirtualMachineService.exec")(
      function* (threadId, input) {
        yield* requireOpen(threadId, input.name);
        if (input.background) {
          const jobId = (yield* random.uuidV4().pipe(Effect.orDie))
            .replaceAll("-", "")
            .slice(0, 12);
          // Record first. If the command loses its reply the guest may still be working.
          yield* updateLease(input.name, (lease) => ({ ...lease, jobs: [...lease.jobs, jobId] }));
          const reply = yield* guestShell(
            input.name,
            startJobScript(jobId, input.command, input.cwd),
            60,
          );
          const logPath = reply.stdout.trim();
          if (reply.returncode !== 0 || !logPath.startsWith("/"))
            return yield* new VirtualMachineError({
              operation: "exec",
              reason: "invalid-response",
            });
          return { jobId, logPath };
        }
        const reply = yield* guestShell(
          input.name,
          input.command,
          input.timeoutSeconds ?? 300,
          input.cwd,
        );
        return { stdout: reply.stdout, stderr: reply.stderr, exitCode: reply.returncode };
      },
      (effect, _threadId, input) => withMachine(input.name, effect),
    ),
    job: Effect.fn("VirtualMachineService.job")(
      function* (threadId, input) {
        yield* requireOpen(threadId, input.name);
        const reply = yield* guestShell(
          input.name,
          readJobScript(input.jobId, input.tailBytes ?? 16_000, input.stop ?? false),
          60,
        );
        const [status = "", logPath = "", ...output] = reply.stdout.split("\n");
        const [marker, state, code] = status.split(" ");
        if (marker !== "T3JOB" || state === "missing")
          return yield* new VirtualMachineError({ operation: "job", reason: "not-found" });
        if (state !== "running" && state !== "exited" && state !== "lost")
          return yield* new VirtualMachineError({ operation: "job", reason: "invalid-response" });
        if (state === "exited" && /^\d+$/.test(code ?? ""))
          yield* updateLease(input.name, (lease) =>
            lease.jobs.includes(input.jobId)
              ? { ...lease, jobs: lease.jobs.filter((id) => id !== input.jobId) }
              : lease,
          );
        return {
          state,
          exitCode: state === "exited" && /^\d+$/.test(code ?? "") ? Number(code) : null,
          output: output.join("\n"),
          logPath,
        } as const;
      },
      (effect, _threadId, input) => withMachine(input.name, effect),
    ),
    inspect: Effect.fn("VirtualMachineService.inspect")(
      function* (threadId, name) {
        yield* requireOpen(threadId, name);
        const known = guests.get(name);
        if (known) return known;
        const guest = parseGuestProbe((yield* guestShell(name, GUEST_PROBE, 30)).stdout);
        if (guest) guests.set(name, guest);
        return guest;
      },
      (effect, _threadId, name) => withMachine(name, effect),
    ),
    knownGuests: Effect.sync(() => Object.fromEntries(guests)),
    hostInventory: hostInventory(),
    otherSessions,
    control: Effect.fn("VirtualMachineService.control")(
      function* (threadId, input) {
        yield* requireOpen(threadId, input.name);
        const { client, cursorSessions } = yield* guestClient(threadId, input.name);
        const session =
          typeof input.arguments.session === "string" && input.arguments.session.length > 0
            ? input.arguments.session
            : undefined;
        return yield* Effect.gen(function* () {
          // The viewer draws presence from cursor hooks even with the guest overlay disabled.
          // Hiding the overlay is cosmetic: a rejection is not retried and never replaces the
          // requested tool's result.
          const configureCursor = Effect.gen(function* () {
            if (cursorSessions.has(session)) return;
            cursorSessions.add(session);
            yield* client["tools/call"]({
              name: "set_agent_cursor_enabled",
              arguments: { enabled: false, ...(session === undefined ? {} : { session }) },
            }).pipe(Effect.ignore);
          });
          // Ended labels reject ordinary tools. Let start_session revive them first.
          if (!["start_session", "end_session", "set_agent_cursor_enabled"].includes(input.tool))
            yield* configureCursor;
          const result = yield* client["tools/call"]({
            name: input.tool,
            arguments: input.arguments,
          });
          if (isEndedSession(result.structuredContent)) cursorSessions.delete(session);
          if (!result.isError) {
            if (input.tool === "end_session") cursorSessions.delete(session);
            if (input.tool === "set_agent_cursor_enabled") cursorSessions.add(session);
            if (input.tool === "start_session") {
              if (isRevivedSession(result.structuredContent)) cursorSessions.delete(session);
              yield* configureCursor;
            }
          }
          return result;
        }).pipe(
          Effect.timeout("60 seconds"),
          // Delivery may already have happened. Evict the transport without replaying input.
          Effect.onError((cause) =>
            cause.reasons.every((reason) => Cause.isFailReason(reason) && isMcpError(reason.error))
              ? Effect.void
              : evictGuest(input.name, threadId),
          ),
          Effect.mapError(
            (cause) =>
              new VirtualMachineError({ operation: "control", reason: "command-failed", cause }),
          ),
        );
      },
      (effect, threadId, input) => withMachine(input.name, effect, { threadId }),
    ),
    tools: Effect.fn("VirtualMachineService.tools")(
      function* (threadId, name) {
        yield* requireOpen(threadId, name);
        const { client } = yield* guestClient(threadId, name);
        const result = yield* client["tools/list"]({}).pipe(
          Effect.timeout("60 seconds"),
          Effect.onError((cause) =>
            cause.reasons.every((reason) => Cause.isFailReason(reason) && isMcpError(reason.error))
              ? Effect.void
              : evictGuest(name, threadId),
          ),
          Effect.mapError(
            (cause) =>
              new VirtualMachineError({ operation: "tools", reason: "command-failed", cause }),
          ),
        );
        return result.tools;
      },
      (effect, threadId, name) => withMachine(name, effect, { threadId }),
    ),
    // The inner screenshot operation supplies its span.
    screenshot: Effect.fnUntraced(function* (threadId, name) {
      return yield* withMachine(name, screenshot(threadId, name));
    }),
    upload: Effect.fn("VirtualMachineService.upload")(
      function* (threadId, input) {
        yield* requireOpen(threadId, input.name);
        const source = yield* workspacePath(
          "upload",
          threadId,
          input.relativePath,
          "existing-file",
        );
        yield* run("upload", ["sandbox", "cp", source, `local:${input.name}:${input.guestPath}`], {
          timeout: "10 minutes",
        });
      },
      (effect, _threadId, input) => withMachine(input.name, effect),
    ),
    download: Effect.fn("VirtualMachineService.download")(
      function* (threadId, input) {
        yield* requireOpen(threadId, input.name);
        const target = yield* workspacePath("download", threadId, input.relativePath, "new-file");
        yield* run(
          "download",
          ["sandbox", "cp", `local:${input.name}:${input.guestPath}`, target],
          {
            timeout: "10 minutes",
          },
        );
        const stat = yield* fs
          .stat(target)
          .pipe(
            Effect.mapError(
              (cause) =>
                new VirtualMachineError({ operation: "download", reason: "storage", cause }),
            ),
          );
        return { bytes: Number(stat.size) };
      },
      (effect, _threadId, input) => withMachine(input.name, effect),
    ),
    viewerLifetime: Effect.fn("VirtualMachineService.viewerLifetime")(function* (id) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const lease = leases.get(id);
          if (!lease) return;
          const remaining = lease.expiresAt - (yield* Clock.currentTimeMillis);
          if (remaining <= 0) return;
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter(() => !leases.has(id)),
            Stream.runHead,
            Effect.asVoid,
            Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.void }),
          );
        }),
      );
    }),
    viewerUpstream: Effect.fn("VirtualMachineService.viewerUpstream")(function* (id) {
      const lease = leases.get(id);
      if (
        !lease ||
        lease.expiresAt <= (yield* Clock.currentTimeMillis) ||
        !(yield* Ref.get(state)).enabled
      ) {
        leases.delete(id);
        return null;
      }
      return lease.origin;
    }),
    restartDesktop: Effect.fn("VirtualMachineService.restartDesktop")(function* (id) {
      const lease = leases.get(id);
      const now = yield* Clock.currentTimeMillis;
      if (!lease || lease.expiresAt <= now) return;
      const last = desktopRestarts.get(lease.name);
      if (last !== undefined && now - last < DESKTOP_RESTART_INTERVAL_MS) return;
      desktopRestarts.set(lease.name, now);
      yield* Effect.logWarning("VM desktop stream has no video; restarting the guest service", {
        name: lease.name,
      });
      // The delay lets this exec reply before the restart ends the service that runs it.
      const reply = yield* guestShell(lease.name, RESTART_DESKTOP_COMMAND, 30).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (reply?.returncode !== 0) {
        desktopRestarts.delete(lease.name);
        return yield* Effect.logWarning("VM guest service restart did not start", {
          name: lease.name,
          returncode: reply?.returncode,
        });
      }
      // The restart drops every thread's guest transport and Cua's element tokens with it.
      guestSettings.delete(lease.name);
      yield* disconnectGuest(lease.name);
    }),
  });
});

export const layer = Layer.effect(VirtualMachineService, make);

export const stateStream = (
  service: VirtualMachineService["Service"],
): Stream.Stream<VirtualMachineState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);
