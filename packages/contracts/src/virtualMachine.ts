import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const VirtualMachineName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
);

export const VirtualMachineTarget = Schema.Struct({ name: VirtualMachineName });
export type VirtualMachineTarget = typeof VirtualMachineTarget.Type;

export const VirtualMachineInventoryTarget = Schema.Struct({
  name: VirtualMachineName,
  identity: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export type VirtualMachineInventoryTarget = typeof VirtualMachineInventoryTarget.Type;

export const VirtualMachinePolicyInput = Schema.Struct({
  ...VirtualMachineInventoryTarget.fields,
  policy: Schema.Literals(["keep", "template", "temporary"]),
  // With "keep": clear the leftover record only if the server confirms that the files are missing.
  filesMissing: Schema.optionalKey(Schema.Boolean),
});
export type VirtualMachinePolicyInput = typeof VirtualMachinePolicyInput.Type;

export const VirtualMachineSavedPolicy = Schema.Struct({
  ...VirtualMachineInventoryTarget.fields,
  policy: Schema.Literals(["template", "temporary"]),
  cleanupAfter: Schema.optionalKey(Schema.Number),
});
export type VirtualMachineSavedPolicy = typeof VirtualMachineSavedPolicy.Type;

const VirtualMachinePolicyState = Schema.Struct({
  ...VirtualMachineSavedPolicy.fields,
  // Set only when a complete listing proved it. "gone" and "not-found" mean that no VM with this
  // name is left in Lume; with "not-found" it was renamed, or a rename could not be ruled out.
  // "unverified" means that the VM has another disk than the saved one. Absent means no known issue.
  issue: Schema.optionalKey(Schema.Literals(["gone", "not-found", "unverified"])),
});

export const VIRTUAL_MACHINE_RETENTION_DAYS = 7;
export const TEMPORARY_VM_HOURS = 24;
export const TEMPORARY_VM_LIMIT = 4;

export const VirtualMachineCreateInput = Schema.Struct({
  name: VirtualMachineName,
  mode: Schema.optionalKey(
    Schema.Literals(["clean", "keep"]).annotate({
      description:
        "Omit for reuse. Use clean only for required fresh state, keep for permanent copies.",
    }),
  ),
  cpu: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 16 })).annotate({
    description: "vCPUs for a new VM. A clone keeps its source's.",
  }),
  memoryGb: Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 64 })).annotate({
    description: "Memory in GB for a new VM. A clone keeps its source's.",
  }),
  from: Schema.optional(
    VirtualMachineName.annotate({
      description:
        'Copy a fully shut down base from device_list with its files, apps and grants. For macOS 27 choose a prepared Lume base under host. Only native Cua guests can fork saved memory, with mode "keep".',
    }),
  ),
});
export type VirtualMachineCreateInput = typeof VirtualMachineCreateInput.Type;

export const VirtualMachineProvisionInput = Schema.Struct({
  ...VirtualMachineCreateInput.fields,
  threadId: Schema.optionalKey(ThreadId),
  source: Schema.optionalKey(
    Schema.Struct({
      ...VirtualMachineInventoryTarget.fields,
      kind: Schema.Literals(["template", "clone"]),
    }),
  ),
});
export type VirtualMachineProvisionInput = typeof VirtualMachineProvisionInput.Type;

export const VirtualMachineOpenInput = Schema.Struct({
  name: VirtualMachineName,
  threadId: ThreadId,
});
export type VirtualMachineOpenInput = typeof VirtualMachineOpenInput.Type;

export const VirtualMachineOpenRequest = Schema.Struct({
  ...VirtualMachineOpenInput.fields,
  renew: Schema.optionalKey(Schema.Boolean),
  reuseIdentity: Schema.optionalKey(VirtualMachineInventoryTarget.fields.identity),
});
export type VirtualMachineOpenRequest = typeof VirtualMachineOpenRequest.Type;

const VirtualMachineSession = Schema.Struct({
  name: VirtualMachineName,
  threadId: ThreadId,
});

const VirtualMachine = Schema.Struct({
  name: VirtualMachineName,
  status: Schema.String,
  // A Lume VM made outside CCode and registered in place. Removing it unregisters it and keeps it.
  adopted: Schema.optionalKey(Schema.Boolean),
});

const VirtualMachineInventoryEntry = Schema.Struct({
  name: VirtualMachineName,
  location: Schema.String,
  allocatedBytes: Schema.optionalKey(Schema.Number),
  identity: Schema.optionalKey(VirtualMachineInventoryTarget.fields.identity),
  power: Schema.String,
  canCopy: Schema.Boolean,
  canSchedule: Schema.Boolean,
  canDelete: Schema.Boolean,
  template: Schema.Boolean,
  cleanupAfter: Schema.optionalKey(Schema.Number),
});
export type VirtualMachineInventoryEntry = typeof VirtualMachineInventoryEntry.Type;

export const VirtualMachineOperation = Schema.Struct({
  name: VirtualMachineName,
  status: Schema.Literals(["creating", "failed"]),
  error: Schema.NullOr(Schema.String),
  lumeRefused: Schema.optionalKey(Schema.Boolean),
  input: Schema.optionalKey(VirtualMachineProvisionInput),
});

export const VirtualMachineState = Schema.Struct({
  enabled: Schema.Boolean,
  available: Schema.Boolean,
  unavailableReason: Schema.NullOr(Schema.String),
  // The last check proved that Lume answers Cua with a 401, so no VM can be started or created.
  lumeRefused: Schema.optionalKey(Schema.Boolean),
  machines: Schema.Array(VirtualMachine),
  // Lume VMs made outside Cua that the user can register in place with `vm.adopt`.
  external: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: VirtualMachineName, status: Schema.String })),
  ),
  hostName: Schema.optionalKey(Schema.String),
  inventory: Schema.optionalKey(Schema.Array(VirtualMachineInventoryEntry)),
  policies: Schema.optionalKey(Schema.Array(VirtualMachinePolicyState)),
  sessions: Schema.Array(VirtualMachineSession),
  // Explicit closes must remain distinguishable from sessions lost on server restart.
  closedSessions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...VirtualMachineSession.fields, id: Schema.String })),
  ),
  operations: Schema.Array(VirtualMachineOperation),
});
export type VirtualMachineState = typeof VirtualMachineState.Type;

export type VirtualMachinePolicyState = typeof VirtualMachinePolicyState.Type;

/** Whether Lume has no VM left for this record. */
export const isVirtualMachineRecordLeftover = ({ issue }: VirtualMachinePolicyState) =>
  issue === "gone" || issue === "not-found";

/** Cua keeps listing a VM after Lume deletes it, so a listed VM can have nothing to open. */
export const isVirtualMachineMissing = (
  state: Pick<VirtualMachineState, "policies">,
  name: string,
) =>
  state.policies?.some(
    (policy) =>
      isVirtualMachineRecordLeftover(policy) && policy.name.toLowerCase() === name.toLowerCase(),
  ) === true;

export const VirtualMachineViewer = Schema.Struct({
  name: VirtualMachineName,
  viewerPath: Schema.String,
  // Relative, so clients schedule renewal on their own clock.
  expiresInMs: Schema.Number,
});
export type VirtualMachineViewer = typeof VirtualMachineViewer.Type;

const GuestPath = TrimmedNonEmptyString.check(Schema.isMaxLength(1024), Schema.isPattern(/^\//));

export const VirtualMachineExecInput = Schema.Struct({
  name: VirtualMachineName,
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(128_000)),
  cwd: Schema.optional(
    GuestPath.annotate({ description: "Absolute guest directory to run in. Default: home." }),
  ),
  timeoutSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })).annotate({
      description: "Seconds before the command is stopped with exitCode 124. Default 300.",
    }),
  ),
  background: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Start the command detached and return a jobId at once. Read it with vm_job. Use for anything that may outlast timeoutSeconds.",
    }),
  ),
});
export type VirtualMachineExecInput = typeof VirtualMachineExecInput.Type;

export const VirtualMachineJobId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{12}$/));
export const VirtualMachineExecResult = Schema.Union([
  Schema.Struct({ stdout: Schema.String, stderr: Schema.String, exitCode: Schema.Number }),
  Schema.Struct({ jobId: VirtualMachineJobId, logPath: Schema.String }),
]);
export type VirtualMachineExecResult = typeof VirtualMachineExecResult.Type;

export const VirtualMachineJobInput = Schema.Struct({
  name: VirtualMachineName,
  jobId: VirtualMachineJobId,
  tailBytes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })).annotate({
      description: "Bytes of combined output to return from the end of the log. Default 16000.",
    }),
  ),
  stop: Schema.optional(
    Schema.Boolean.annotate({ description: "Terminate the job before reading it." }),
  ),
});
export type VirtualMachineJobInput = typeof VirtualMachineJobInput.Type;
export const VirtualMachineJobResult = Schema.Struct({
  // `lost` means the job's process is gone without an exit code, as after a guest restart.
  state: Schema.Literals(["running", "exited", "lost"]),
  exitCode: Schema.NullOr(Schema.Number),
  output: Schema.String,
  logPath: Schema.String,
});
export type VirtualMachineJobResult = typeof VirtualMachineJobResult.Type;

export const VirtualMachineGuest = Schema.Struct({
  macos: Schema.String,
  cpu: Schema.NullOr(Schema.Number),
  memoryGb: Schema.NullOr(Schema.Number),
  diskFreeGb: Schema.NullOr(Schema.Number),
  user: Schema.String,
  // Null without a full Xcode. The Command Line Tools alone cannot run xcodebuild or XCTest.
  xcode: Schema.NullOr(Schema.String),
  swift: Schema.NullOr(Schema.String),
  homebrew: Schema.Boolean,
  sipEnabled: Schema.NullOr(Schema.Boolean),
  passwordlessSudo: Schema.Boolean,
});
export type VirtualMachineGuest = typeof VirtualMachineGuest.Type;

export const VirtualMachineHostMachine = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  cpu: Schema.NullOr(Schema.Number),
  memoryGb: Schema.NullOr(Schema.Number),
  // False for Lume VMs other tools created. Agents can clone a stopped one; only the user adopts one.
  managed: Schema.Boolean,
});
export const VirtualMachineHostInventory = Schema.Struct({
  runningLimit: Schema.Number,
  machines: Schema.Array(VirtualMachineHostMachine),
});
export type VirtualMachineHostInventory = typeof VirtualMachineHostInventory.Type;

export const VirtualMachineControlInput = Schema.Struct({
  name: VirtualMachineName,
  tool: TrimmedNonEmptyString,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});
export type VirtualMachineControlInput = typeof VirtualMachineControlInput.Type;

export const VirtualMachineUploadInput = Schema.Struct({
  name: VirtualMachineName,
  relativePath: TrimmedNonEmptyString,
  guestPath: TrimmedNonEmptyString.check(Schema.isPattern(/^\//)),
});
export type VirtualMachineUploadInput = typeof VirtualMachineUploadInput.Type;

export const VirtualMachineDownloadInput = Schema.Struct({
  name: VirtualMachineName,
  guestPath: GuestPath,
  relativePath: TrimmedNonEmptyString,
});
export type VirtualMachineDownloadInput = typeof VirtualMachineDownloadInput.Type;

export const VirtualMachineToolsInput = Schema.Struct({
  name: VirtualMachineName,
  tools: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "Tool names to return with their full JSON schemas. Omit to list every tool's name and description only.",
    }),
  ),
});
export type VirtualMachineToolsInput = typeof VirtualMachineToolsInput.Type;

export const VirtualMachineScreenshot = Schema.Struct({
  name: VirtualMachineName,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    data: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
  }),
});
export type VirtualMachineScreenshot = typeof VirtualMachineScreenshot.Type;

/** For agents. Apps show their own translated text when an error or the state has `lumeRefused`. */
export const LUME_REFUSED_AGENT_MESSAGE =
  "Lume refused Cua's request (401), so CCode can't open or create Mac VMs. Newer Lume versions need a sign-in token that older Cua Spaces versions don't send. Ask the user to update Cua Spaces on the VM host, which may fix it. Tell them that some copied or adopted VMs may still not start after the update. Don't retry until they have, and don't start the VM with Lume directly.";

export class VirtualMachineError extends Schema.TaggedError<VirtualMachineError>()(
  "VirtualMachineError",
  {
    operation: Schema.String,
    reason: Schema.Literals([
      "disabled",
      "unavailable",
      "not-found",
      "not-open",
      "busy",
      "source-running",
      "inventory-changed",
      "protected",
      "shared",
      "already-exists",
      "reuse-available",
      "temporary-limit",
      "command-failed",
      "invalid-response",
      "storage",
    ]),
    reusable: Schema.optionalKey(
      Schema.Struct({
        ...VirtualMachineInventoryTarget.fields,
        reuseIdentity: VirtualMachineInventoryTarget.fields.identity,
      }),
    ),
    command: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
    exitCode: Schema.optional(Schema.Int),
    failure: Schema.optional(
      Schema.Literals([
        "network-gateway",
        "guest-route",
        "disk-space",
        "vm-limit",
        "image-download",
        "local-service",
        "permission",
        "timeout",
        "spawn",
        "output-limit",
        "read",
        "command-exit",
      ]),
    ),
    // Lume answered Cua with a 401. A new `failure` value would not decode in older clients, so
    // `failure` stays "local-service" here.
    lumeRefused: Schema.optional(Schema.Boolean),
    diagnosticId: Schema.optional(Schema.String.check(Schema.isMaxLength(32))),
    // Running macOS VMs on the host when a start hit Apple's limit of two.
    runningMachines: Schema.optional(
      Schema.Array(Schema.String.check(Schema.isMaxLength(128))).check(Schema.isMaxLength(8)),
    ),
    // Temporary VMs that count toward the limit when a create reached it.
    temporaryMachines: Schema.optional(
      Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(8)),
    ),
    // Threads other than the caller's that hold the VM open.
    otherThreads: Schema.optional(Schema.Int),
    // Why a session this thread once held is gone.
    closedBy: Schema.optional(Schema.Literals(["close", "suspend", "delete", "disable"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        if (this.operation === "remove-record")
          return "Nothing was removed. CCode can't check whether this VM's files are gone while virtual machines are off. Turn them on and try again.";
        return "Enable virtual machines in the Virtual machine panel first.";
      case "unavailable":
        return "Virtual machines require an Apple silicon Mac with Lume and Cua installed.";
      case "not-found":
        switch (this.operation) {
          case "job":
            return "No background job with this id exists in this VM. Jobs are lost when the VM is deleted.";
          case "upload":
            return "relativePath must name a file inside this thread's workspace, and any symlink must point inside it too.";
          case "download":
            return "relativePath must stay inside this thread's workspace, in a directory that exists, and must not name a symlink or a directory.";
          default:
            return "This virtual machine was not found. Refresh the VM list.";
        }
      case "not-open":
        switch (this.closedBy) {
          case "suspend":
            return "Someone suspended this virtual machine from the Device panel or another thread, and that ended every thread's session on it. Call device_open to resume it. Processes in the guest kept their state.";
          case "delete":
            return "This virtual machine was deleted. Call device_list for the machines that remain.";
          case "disable":
            return "Virtual machines were turned off for this environment, and that ended every session.";
          case "close":
            return "This thread's session on the virtual machine was closed. Call device_open again to keep using it.";
          default:
            return "Open this virtual machine in the thread before controlling it. Sessions are per thread and end when CCode restarts.";
        }
      case "busy":
        return "A virtual machine operation is already running.";
      case "reuse-available":
        return `No VM was created. This thread can reuse ${this.reusable?.name} with its previous files and settings. If safe, call device_open with virtualMachine "${this.reusable?.name}" and reuseIdentity "${this.reusable?.reuseIdentity}". For isolation or first-run tests, retry vm_create with mode "clean".`;
      case "temporary-limit":
        return `This environment already has ${TEMPORARY_VM_LIMIT} temporary VMs${this.temporaryMachines?.length ? `: ${this.temporaryMachines.join(", ")}` : ""}. Reuse a compatible copy or choose Release for cleanup in Devices. Use Keep VM to clear a stale schedule or retain a guest.`;
      case "source-running":
        if (this.operation === "clone-saved-state")
          return "This Lume VM has saved memory. A fork can lose access to the guest network. Choose a fully shut down base without saved memory.";
        if (this.operation === "adopt")
          return "Shut this VM down in Lume first. CCode gives the guest its access token when it starts the VM.";
        return "Suspend the source VM before cloning it. A clone copies the source's disk, which must not change during the copy.";
      case "inventory-changed":
        if (this.operation === "remove-record")
          return "Nothing was removed. CCode couldn't confirm that this VM's files are gone. Refresh the VM list and try again.";
        return "Lume could not verify the same unique VM. Refresh the VM list and select it again.";
      case "protected":
        if (this.operation === "release-unverified")
          return "The VM was suspended, but CCode could not verify its saved state. Automatic cleanup is paused. Reopen it and release it again or choose Keep VM.";
        if (this.operation === "release")
          return "Open the temporary VM in its original thread and check that background jobs have finished before releasing it.";
        if (this.operation === "temporary-owner")
          return "Temporary VMs are private to their thread. Choose Keep VM in Devices before sharing one or using it as a base.";
        if (this.operation === "temporary-registration")
          return "The new VM could not be verified for cleanup. CCode kept it. Check Devices before creating another copy.";
        return "This VM is in use, has saved memory, is a template, or is outside the scope of this action. Refresh the VM list.";
      case "shared":
        return `${this.otherThreads ?? "Other"} other thread${this.otherThreads === 1 ? " has" : "s have"} this VM open, and suspending it would end their sessions. Call device_close without shutdown, or ask the user to suspend it from the Device panel.`;
      case "already-exists":
        return "A virtual machine with this name already exists. Choose a different name.";
      case "command-failed":
        if (this.lumeRefused) return LUME_REFUSED_AGENT_MESSAGE;
        if (this.operation === "desktop-startup")
          return this.failure === "guest-route"
            ? "Cua’s gateway reported no route to the macOS guest service on port 3211. Check guest networking on the VM host. For a fork, use a fully shut down base without saved memory."
            : "The macOS guest service did not issue a viewer ticket within two minutes. Check guest startup and the cua-spacesd service inside the VM before reconnecting.";
        if (this.command) {
          const explanations = {
            "guest-route": "Cua’s gateway reported no route to the guest service.",
            "network-gateway":
              "Cua could not locate its cua-netgw network gateway. Set CUA_NETGW to the matching helper on the VM host, or repair the Cua installation, then retry.",
            "disk-space":
              "Cua reported insufficient disk space. Free storage on the VM host, then retry.",
            "vm-limit":
              "macOS reported its running VM limit was reached. Suspend another VM on this host, then retry.",
            "image-download":
              "The macOS image could not be downloaded. Check the VM host's network connection and image registry access, then retry.",
            "local-service":
              "Cua could not reach its local VM service. Check the Cua and Lume services on the VM host, then retry.",
            permission:
              "The VM host denied access. Check Cua's permissions on that host, then retry.",
            timeout: "Cua exceeded the command's time limit. Check the VM host before retrying.",
            spawn:
              "The VM host could not launch Cua. Check its installation and executable permissions.",
            "output-limit": "Cua's response exceeded the command output limit.",
            read: "The VM host could not read Cua's response.",
            "command-exit": "Cua reported a command failure.",
          };
          const summary =
            this.operation === "create" ? "macOS setup failed" : "Virtual machine operation failed";
          const exit = this.exitCode === undefined ? "" : ` (exit ${this.exitCode})`;
          const explanation =
            this.failure === undefined
              ? "Cua reported a command failure."
              : this.failure === "vm-limit" && this.runningMachines?.length
                ? `Apple allows two running macOS VMs per Mac, and these are running: ${this.runningMachines.join(", ")}. Suspend one, or ask the user which may be stopped, then retry.`
                : explanations[this.failure];
          const reference = this.diagnosticId
            ? ` Open Diagnostics on the VM host and search its logs for Diagnostic ID: ${this.diagnosticId}.`
            : " Check the VM host's diagnostics and logs for the command output.";
          return `${summary}: ${this.command}${exit}. ${explanation}${reference}`;
        }
        if (this.operation === "create")
          return "The macOS setup command failed. Check the VM host's diagnostics and logs.";
        return `The virtual machine ${this.operation} command failed. Check the environment server logs.`;
      case "invalid-response":
        return "Cua returned an unsupported response. Update Cua and try again.";
      case "storage":
        if (this.operation === "adopted-registry")
          return "CCode could not read which VMs were added from Lume (virtual-machines/adopted.json in its data folder), so it deletes and adds no VMs. Fix or restore that file, then restart CCode.";
        return "Virtual machine settings could not be saved.";
    }
  }
}
