import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { LUME_REFUSED_MESSAGE } from "@t3tools/client-runtime/state/virtual-machines-copy";
import {
  VIRTUAL_MACHINE_RETENTION_DAYS,
  TEMPORARY_VM_HOURS,
  VirtualMachineError,
  VirtualMachineName,
  isVirtualMachineRecordLeftover,
  type VirtualMachineProvisionInput,
  type VirtualMachineInventoryEntry,
  type VirtualMachineInventoryTarget,
  type VirtualMachinePolicyInput,
  type VirtualMachinePolicyState,
} from "@t3tools/contracts/virtualMachine";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import {
  ArrowUpRight,
  Copy,
  Pin,
  Timer,
  Check,
  CircleAlert,
  Monitor,
  MoreHorizontal,
  Play,
  Plus,
  Square,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Dialog } from "~/components/ui/dialog";
import { DiscoveryList } from "~/components/ui/discovery-list";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "~/components/ui/wizard";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  formatVirtualMachineError,
  virtualMachineEnvironment as vm,
  useVirtualMachinesSupported,
} from "~/state/virtualMachines";
import { isRunningVirtualMachine } from "./VirtualMachineDeviceView";
import { requestVirtualMachineOpen } from "./virtualMachinePanelSession";

const isValidName = Schema.is(VirtualMachineName);
const isVirtualMachineError = Schema.is(VirtualMachineError);
type CreateMode = "fresh" | "template" | "clone";
type CreateSource = NonNullable<VirtualMachineProvisionInput["source"]>;
type CreateDraft = {
  readonly mode: CreateMode;
  readonly source: CreateSource | null;
  readonly keep?: boolean;
  readonly reusable?: VirtualMachineError["reusable"];
};
const freshDraft: CreateDraft = { mode: "fresh", source: null };
type InventoryAction = VirtualMachineInventoryTarget & {
  readonly action: "delete" | VirtualMachinePolicyInput["policy"];
  readonly host: string;
  readonly location?: string;
  // Lume has no files under this name, so "keep" only removes the leftover record.
  readonly filesMissing?: boolean;
};

function VmDetails(props: {
  readonly status: string;
  readonly origin: "managed" | "adopted" | "discovered";
  readonly details: VirtualMachineInventoryEntry | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { details, origin } = props;
  const status = origin === "discovered" ? props.status : (details?.power ?? props.status);
  const power =
    {
      ready: gt`Running`,
      running: gt`Running`,
      stopped: gt`Stopped`,
      suspended: gt`Suspended`,
      provisioning: gt`Provisioning`,
      ambiguous: gt`Name matches multiple VMs`,
    }[status] ?? gt`Unknown state`;
  const ownership = {
    managed: gt`CCode-managed`,
    adopted: gt`Adopted from Lume`,
    discovered: gt`Discovered in Lume · Origin unknown`,
  }[origin];
  const cleanup =
    details?.cleanupAfter === undefined
      ? null
      : new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(details.cleanupAfter);
  return (
    <>
      <span className="text-xs text-muted-foreground">
        {ownership} · {power}
      </span>
      {details && (
        <span className="text-xs text-muted-foreground">
          {gt`Storage: ${{ location: details.location }}`}
          {details.allocatedBytes !== undefined && (
            <> · {gt`${{ size: formatBytes(details.allocatedBytes) }} allocated`}</>
          )}
        </span>
      )}
      {details?.template && (
        <span className="text-xs text-muted-foreground">
          <T>Reusable template</T>
        </span>
      )}
      {cleanup && (
        <span className="text-xs text-muted-foreground">
          {origin === "managed"
            ? gt`Temporary · Cleanup after ${{ time: cleanup }} when released`
            : gt`Temporary · Cleanup after ${{ time: cleanup }} when shut down`}
        </span>
      )}
    </>
  );
}

function VmInventoryActions(props: {
  readonly details: VirtualMachineInventoryEntry | undefined;
  readonly canCreate: boolean;
  readonly canMaintain: boolean;
  readonly clone: (source: CreateSource) => void;
  readonly selectAction: (
    target: VirtualMachineInventoryTarget,
    action: InventoryAction["action"],
    location: string,
  ) => void;
}) {
  const { details, canCreate, canMaintain } = props;
  const identity = details?.identity;
  if (!details || !identity) return null;
  const target = { name: details.name, identity };
  return (
    <>
      <MenuItem
        disabled={!canCreate || !details.canCopy}
        onClick={() => props.clone({ ...target, kind: "clone" })}
      >
        <Copy /> <T>Clone VM</T>
      </MenuItem>
      {details.template ? (
        <MenuItem
          disabled={!canMaintain}
          onClick={() => props.selectAction(target, "keep", details.location)}
        >
          <Unlink /> <T>Remove template designation</T>
        </MenuItem>
      ) : (
        <MenuItem
          disabled={!canMaintain || !details.canCopy}
          onClick={() => props.selectAction(target, "template", details.location)}
        >
          <Pin /> <T>Mark as template</T>
        </MenuItem>
      )}
      {details.cleanupAfter !== undefined ? (
        <MenuItem
          disabled={!canMaintain}
          onClick={() => props.selectAction(target, "keep", details.location)}
        >
          <Pin /> <T>Keep VM</T>
        </MenuItem>
      ) : (
        details.canSchedule && (
          <MenuItem
            disabled={!canMaintain}
            onClick={() => props.selectAction(target, "temporary", details.location)}
          >
            <Timer /> <T>Schedule cleanup</T>
          </MenuItem>
        )
      )}
      {details.canDelete && (
        <MenuItem
          disabled={!canMaintain}
          onClick={() => props.selectAction(target, "delete", details.location)}
        >
          <Trash2 /> <T>Delete from Lume</T>
        </MenuItem>
      )}
    </>
  );
}

function LumeSetupGuide(props: { readonly reason: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      {props.reason}{" "}
      <a
        href="https://cua.ai/docs/lume/quickstart"
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-4"
      >
        <T>Setup guide</T>
      </a>
    </p>
  );
}

/** macOS VMs as a platform in device setup, beside iOS and Android. */
export function VirtualMachineSetup({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const supported = useVirtualMachinesSupported(environmentId);
  const query = useEnvironmentQuery(supported ? vm.state({ environmentId, input: {} }) : null);
  const canConfigure = useAtomValue(vm.configure.permissionAtom(environmentId));
  const configure = useAtomCommand(vm.configure, { reportFailure: false });
  const list = useAtomCommand(vm.list, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<{
    environmentId: EnvironmentId;
    checking: boolean;
    error: string | null;
  } | null>(null);
  const currentDiscovery = discovery?.environmentId === environmentId ? discovery : null;
  const checking = currentDiscovery === null || currentDiscovery.checking;
  const failure = error ?? currentDiscovery?.error ?? query.error;
  const discover = async (targetEnvironmentId = environmentId) => {
    const started = { environmentId: targetEnvironmentId, checking: true, error: null };
    setDiscovery(started);
    const result = await list({ environmentId: targetEnvironmentId, input: {} });
    setDiscovery((current) =>
      current === started
        ? {
            ...started,
            checking: false,
            error: result._tag === "Failure" ? formatVirtualMachineError(result.cause, m) : null,
          }
        : current,
    );
  };
  const discoverOnMount = useEffectEvent(discover);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- setup also opens outside the Device panel, so it must discover host VM support itself
  useEffect(() => {
    if (supported) {
      // oxlint-disable-next-line react/set-state-in-effect -- Probing the host starts an RPC and shows its pending state.
      void discoverOnMount(environmentId);
    }
  }, [environmentId, supported]);
  const state = query.data;
  if (!supported || !state) return null;
  const creating = state.operations.some((operation) => operation.status === "creating");
  const lumeRefused = state.enabled && state.available && state.lumeRefused === true;
  const ready = state.enabled && state.available && !lumeRefused;
  return (
    <section className="space-y-3 text-sm">
      <h3 className="font-medium">
        <T>Check macOS VM support</T>
      </h3>
      <div className="flex items-start gap-2 rounded-md border border-border/60 px-3 py-2">
        {checking ? (
          <Spinner size="sm" />
        ) : ready ? (
          <Check className="mt-0.5 size-4 shrink-0 text-success" />
        ) : (
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            <T>macOS virtual machines</T>
          </p>
          <p className="text-xs text-muted-foreground">
            {checking
              ? gt`Checking Lume and Cua…`
              : ready
                ? gt`Lume and Cua are available. Each VM is a separate Mac that does not share host folders or your clipboard.`
                : state.enabled
                  ? gt`macOS VM support needs attention.`
                  : gt`Run separate Macs through Lume and Cua. The first image download is about 24 GB and needs at least 60 GB free disk space.`}
          </p>
        </div>
        <Switch
          checked={state.enabled}
          disabled={!canConfigure || pending || creating}
          aria-label={gt`Use macOS virtual machines`}
          onCheckedChange={(enabled) => {
            setPending(true);
            setError(null);
            void configure({ environmentId, input: { enabled: Boolean(enabled) } })
              .then((result) => {
                if (result._tag === "Failure") setError(formatVirtualMachineError(result.cause, m));
              })
              .finally(() => setPending(false));
          }}
        />
      </div>
      {!checking && state.unavailableReason && <LumeSetupGuide reason={state.unavailableReason} />}
      {!checking && lumeRefused && (
        <p className="text-xs text-muted-foreground">{m(LUME_REFUSED_MESSAGE)}</p>
      )}
      {failure && (
        <p role="alert" className="text-xs text-destructive">
          {failure}
        </p>
      )}
      {!checking && (failure || (state.enabled && !ready)) && (
        <Button variant="outline" size="sm" onClick={() => void discover()}>
          <T>Retry VM discovery</T>
        </Button>
      )}
    </section>
  );
}

/** macOS VMs in the Device panel's list, beside simulators and emulators. */
export function VirtualMachineDeviceSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly discoveryError?: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { threadRef } = props;
  const { environmentId } = threadRef;
  const supported = useVirtualMachinesSupported(environmentId);
  const query = useEnvironmentQuery(supported ? vm.state({ environmentId, input: {} }) : null);
  const state = query.data;
  const canConfigure = useAtomValue(vm.configure.permissionAtom(environmentId));
  const canOperate = useAtomValue(vm.open.permissionAtom(environmentId));
  const canSetPolicy = useAtomValue(vm.setPolicy.permissionAtom(environmentId));
  const canRemoveExternal = useAtomValue(vm.removeExternal.permissionAtom(environmentId));
  const setPolicy = useAtomCommand(vm.setPolicy, { reportFailure: false });
  const removeExternal = useAtomCommand(vm.removeExternal, { reportFailure: false });
  const configure = useAtomCommand(vm.configure, { reportFailure: false });
  const create = useAtomCommand(vm.create, { reportFailure: false });
  const stop = useAtomCommand(vm.stop, { reportFailure: false });
  const remove = useAtomCommand(vm.remove, { reportFailure: false });
  const dismiss = useAtomCommand(vm.dismiss, { reportFailure: false });
  const adopt = useAtomCommand(vm.adopt, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<CreateDraft>(freshDraft);
  // "Retry setup" must repeat a failed clone from its own source, not download Tahoe.
  const [attemptedSources, setAttemptedSources] = useState<Readonly<Record<string, CreateDraft>>>(
    {},
  );
  const [inventoryAction, setInventoryAction] = useState<InventoryAction | null>(null);
  const [deleteName, setDeleteName] = useState<string | null>(null);
  const [adoptName, setAdoptName] = useState<string | null>(null);
  if (!supported || !state) return null;
  const lumeRefusedMessage = m(LUME_REFUSED_MESSAGE);
  // A refusal ends when Lume accepts Cua again, not when its error is dismissed.
  const currentError = error === lumeRefusedMessage && !state.lumeRefused ? null : error;
  const failure = currentError ?? props.discoveryError;

  const nameError =
    name.length > 0 && !isValidName(name)
      ? /^[a-zA-Z0-9]/.test(name)
        ? gt`Use only letters, numbers, hyphens, and underscores.`
        : gt`Start the name with a letter or number.`
      : [...state.machines, ...(state.external ?? [])].some(
            (machine) => machine.name.toLowerCase() === name.toLowerCase(),
          )
        ? gt`A virtual machine with this name already exists. Choose a different name.`
        : null;
  const creationRunning = state.operations.some((entry) => entry.status === "creating");
  const run = async <A, E>(label: string, command: () => Promise<AtomCommandResult<A, E>>) => {
    setBusy(label);
    setError(null);
    const result = await command();
    setBusy(null);
    if (result._tag === "Failure") setError(formatVirtualMachineError(result.cause, m));
    return result._tag === "Success";
  };
  const openMachine = (machineName: string, reuseIdentity?: string) => {
    requestVirtualMachineOpen(threadRef, machineName, reuseIdentity);
    useRightPanelStore.getState().openVirtualMachine(threadRef, machineName);
  };
  const suspendMachine = async (machineName: string, identity?: string) => {
    const input = {
      name: machineName,
      ...(identity ? { release: { threadId: threadRef.threadId, identity } } : {}),
    };
    if (await run(machineName, () => stop({ environmentId, input })))
      useRightPanelStore.getState().releaseVirtualMachineTabs(environmentId, machineName);
  };
  const deleteMachine = async (machineName: string) => {
    if (await run(machineName, () => remove({ environmentId, input: { name: machineName } })))
      useRightPanelStore.getState().releaseVirtualMachineTabs(environmentId, machineName);
    setDeleteName(null);
  };
  const adoptMachine = async (machineName: string) => {
    setAdoptName(null);
    if (await run(machineName, () => adopt({ environmentId, input: { name: machineName } })))
      openMachine(machineName);
  };
  const external = state.external ?? [];
  const inventory = new Map((state.inventory ?? []).map((entry) => [entry.name, entry]));
  const policies = state.policies ?? [];
  const isVerified = (policy: VirtualMachinePolicyState) =>
    inventory.get(policy.name)?.identity === policy.identity;
  const runningNames = new Set(
    state.machines.filter(isRunningVirtualMachine).map((machine) => machine.name),
  );
  // A running VM stays in its usual row, where it can be opened and suspended.
  const attention = policies.filter(
    (policy) =>
      isVirtualMachineRecordLeftover(policy) ||
      (policy.issue === "unverified" && !runningNames.has(policy.name)),
  );
  // These can't be opened until their record is resolved. Unverified templates and discovered VMs
  // can, so they keep their usual row too.
  const blockedNames = new Set(
    attention
      .filter(
        (policy) =>
          isVirtualMachineRecordLeftover(policy) || (canSetPolicy && policy.policy === "temporary"),
      )
      .map((policy) => policy.name.toLowerCase()),
  );
  const templateNames = new Set(
    (state.policies ?? [])
      .filter((policy) => policy.policy === "template")
      .map((policy) => policy.name.toLowerCase()),
  );
  const sources = [...inventory.values()]
    .filter(
      (entry) => entry.identity && entry.canCopy && (draft.mode !== "template" || entry.template),
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const selectedSource = sources.find(
    (entry) => entry.name === draft.source?.name && entry.identity === draft.source?.identity,
  );
  const sourceUnavailable = draft.mode !== "fresh" && !selectedSource;
  const reusable =
    draft.reusable &&
    inventory.get(draft.reusable.name)?.identity === draft.reusable.identity &&
    state.policies?.some(
      (entry) => entry.identity === draft.reusable?.identity && entry.policy === "temporary",
    )
      ? draft.reusable
      : undefined;
  const createMachine = async (clean = false) => {
    if (!isValidName(name) || nameError || sourceUnavailable || !canOperate || busy !== null)
      return;
    const input: VirtualMachineProvisionInput = {
      name,
      cpu: 4,
      memoryGb: 8,
      ...(draft.source ? { source: draft.source, threadId: threadRef.threadId } : {}),
      ...(draft.keep ? { mode: "keep" } : clean ? { mode: "clean" } : {}),
    };
    setBusy(name);
    setError(null);
    const result = await create({ environmentId, input });
    setBusy(null);
    if (result._tag === "Failure") {
      const failure = Cause.squash(result.cause);
      if (isVirtualMachineError(failure) && failure.reusable) {
        setDraft({ ...draft, reusable: failure.reusable });
      } else setError(formatVirtualMachineError(result.cause, m));
      return;
    }
    setAttemptedSources((current) => ({ ...current, [name]: draft }));
    setCreating(false);
    setName("");
    setDraft(freshDraft);
  };
  const beginClone = (source: CreateSource) => {
    setName("");
    setDraft({ mode: "clone", source });
    setError(null);
    setCreating(true);
  };
  const selectAction = (
    target: VirtualMachineInventoryTarget,
    action: InventoryAction["action"],
    location?: string,
    filesMissing = false,
  ) => {
    if (state.hostName)
      setInventoryAction({
        name: target.name,
        identity: target.identity,
        action,
        filesMissing,
        host: state.hostName,
        ...(location ? { location } : {}),
      });
  };
  const applyInventoryAction = async (selected: InventoryAction) => {
    const { action, name, identity, filesMissing } = selected;
    if (busy !== null || (action === "delete" ? !canRemoveExternal : !canSetPolicy)) return;
    setInventoryAction(null);
    if (action === "delete") {
      await run(name, () => removeExternal({ environmentId, input: { name, identity } }));
    } else {
      await run(name, () =>
        setPolicy({
          environmentId,
          input: { name, identity, policy: action, ...(filesMissing ? { filesMissing } : {}) },
        }),
      );
    }
  };
  const inventoryActions = {
    canCreate: canOperate && !creationRunning && busy === null,
    canMaintain: canSetPolicy && canRemoveExternal && Boolean(state.hostName) && busy === null,
    clone: beginClone,
    selectAction,
  };

  const deleteAdopted =
    state.machines.find((machine) => machine.name === deleteName)?.adopted === true;
  const machines = state.machines
    .filter(
      (machine) =>
        !state.operations.some((operation) => operation.name === machine.name) &&
        !blockedNames.has(machine.name.toLowerCase()),
    )
    .toSorted(
      (a, b) =>
        Number(isRunningVirtualMachine(b)) - Number(isRunningVirtualMachine(a)) ||
        a.name.localeCompare(b.name),
    );
  const shownNames = new Set(machines.map((machine) => machine.name));
  // Without a verified match or a usual row, this is the only place to cancel a saved record.
  const unknown = policies.filter(
    (policy) =>
      !policy.issue &&
      (!state.enabled ||
        !state.available ||
        (!isVerified(policy) &&
          !shownNames.has(policy.name) &&
          !state.operations.some(
            (operation) => operation.name === policy.name && operation.status === "creating",
          ))),
  );
  const renderRecord = (policy: VirtualMachinePolicyState) => (
    <div key={policy.identity} className="flex items-center gap-3 px-3 py-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
        <CircleAlert className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm font-medium text-foreground">{policy.name}</p>
        <p className="text-xs text-muted-foreground">
          {policy.issue === "gone"
            ? gt`Files are gone. This is a leftover record.`
            : policy.issue === "not-found"
              ? gt`No VM with this name is left in Lume. It was deleted or renamed.`
              : policy.issue === undefined
                ? gt`CCode can't check this VM right now.`
                : policy.policy === "temporary"
                  ? gt`CCode can't confirm this is the same VM, so it won't delete it automatically.`
                  : gt`CCode can't confirm this is the VM you marked as a template.`}
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={!inventoryActions.canMaintain}
        onClick={() =>
          selectAction(policy, "keep", undefined, isVirtualMachineRecordLeftover(policy))
        }
      >
        {isVirtualMachineRecordLeftover(policy) ? (
          <T>Remove record</T>
        ) : policy.policy === "temporary" ? (
          <T>Keep VM</T>
        ) : (
          <T>Remove template designation</T>
        )}
      </Button>
    </div>
  );

  return (
    <section className="w-full space-y-3 text-left">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Monitor className="size-4 shrink-0" />
        <h3 className="min-w-0 flex-1 font-medium">
          <T>macOS virtual machines</T>
        </h3>
        {state.enabled && (
          <Button
            variant="outline"
            size="sm"
            disabled={!canOperate || !state.available || creationRunning}
            onClick={() => {
              setName("");
              setDraft(freshDraft);
              setError(null);
              setCreating(true);
            }}
          >
            <Plus /> <T>Create VM</T>
          </Button>
        )}
      </div>
      {state.enabled && state.available && state.lumeRefused && failure !== lumeRefusedMessage && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-border/60 px-3 py-2 text-xs text-foreground"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <p className="min-w-0 flex-1">{lumeRefusedMessage}</p>
        </div>
      )}
      {failure && (
        <div role="alert" className="flex items-start gap-2 text-xs text-destructive">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{failure}</p>
          {currentError && (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Dismiss virtual machine error`}
              onClick={() => setError(null)}
            >
              <X />
            </Button>
          )}
        </div>
      )}
      {attention.length > 0 && (
        <div className="space-y-2">
          {state.enabled && state.available && (
            <p className="text-xs text-muted-foreground">
              <T>Needs attention</T>
            </p>
          )}
          <DiscoveryList>{attention.map(renderRecord)}</DiscoveryList>
        </div>
      )}
      {!state.enabled ? (
        <DiscoveryList>
          <div className="flex items-center gap-3 px-3 py-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
              <Monitor className="size-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm text-foreground">
                <T>Off on this environment</T>
              </p>
              {state.unavailableReason ? (
                <LumeSetupGuide reason={state.unavailableReason} />
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Separate Macs for testing apps, run through Lume and Cua.</T>
                </p>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={!canConfigure || busy !== null}
              onClick={() =>
                void run("configure", () => configure({ environmentId, input: { enabled: true } }))
              }
            >
              {busy === "configure" && <Spinner size="xs" />}
              <T>Turn on</T>
            </Button>
          </div>
        </DiscoveryList>
      ) : !state.available ? (
        state.unavailableReason && <LumeSetupGuide reason={state.unavailableReason} />
      ) : machines.length === 0 && state.operations.length === 0 ? (
        external.length === 0 &&
        policies.length === 0 && (
          <p className="text-xs text-muted-foreground">
            <T>No macOS virtual machines yet.</T>
          </p>
        )
      ) : (
        <DiscoveryList>
          {state.operations.map((operation) => {
            const machine = state.machines.find((entry) => entry.name === operation.name);
            const copying =
              operation.input?.source !== undefined || operation.input?.from !== undefined;
            const preparingDesktop = machine !== undefined && isRunningVirtualMachine(machine);
            return (
              <div
                key={operation.name}
                role={operation.status === "creating" ? "status" : "alert"}
                className="flex items-start gap-3 px-3 py-3"
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
                  {operation.status === "creating" ? (
                    <Spinner size="xs" />
                  ) : (
                    <Monitor className="size-4" />
                  )}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="break-words text-sm font-medium text-foreground">
                    {operation.name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {operation.status === "creating"
                      ? preparingDesktop
                        ? gt`Preparing desktop and input…`
                        : copying
                          ? gt`Copying the source VM…`
                          : gt`Downloading and preparing macOS…`
                      : operation.lumeRefused
                        ? lumeRefusedMessage
                        : operation.error}
                  </p>
                  {operation.status === "creating" && !copying && (
                    <div
                      className="flex w-24 gap-1 pt-1"
                      aria-label={
                        preparingDesktop
                          ? gt`Step 2 of 2: prepare desktop`
                          : gt`Step 1 of 2: download macOS`
                      }
                    >
                      <span className="h-1 flex-1 rounded-full bg-foreground/60" />
                      <span
                        className={cn(
                          "h-1 flex-1 rounded-full",
                          preparingDesktop ? "bg-foreground/60" : "bg-muted",
                        )}
                      />
                    </div>
                  )}
                  {operation.status === "failed" && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canOperate || creationRunning}
                      onClick={() => {
                        if (machine) {
                          openMachine(operation.name);
                          return;
                        }
                        setName(operation.name);
                        const previous = operation.input?.source;
                        setDraft(
                          previous
                            ? {
                                mode: previous.kind,
                                source: previous,
                                keep: operation.input?.mode === "keep",
                              }
                            : (attemptedSources[operation.name] ??
                                (operation.input?.from
                                  ? { mode: "clone", source: null }
                                  : freshDraft)),
                        );
                        setCreating(true);
                      }}
                    >
                      {machine
                        ? preparingDesktop
                          ? gt({ context: "verb, opens a virtual machine" })`Open`
                          : gt({ context: "verb, starts a virtual machine" })`Start`
                        : gt`Retry setup`}
                    </Button>
                  )}
                </div>
                {operation.status === "failed" && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Dismiss failed creation of ${{ name: operation.name }}`}
                    disabled={!canOperate}
                    onClick={() =>
                      void run(operation.name, () =>
                        dismiss({ environmentId, input: { name: operation.name } }),
                      )
                    }
                  >
                    <X />
                  </Button>
                )}
              </div>
            );
          })}
          {machines.map((machine) => {
            const running = isRunningVirtualMachine(machine);
            const details = inventory.get(machine.name);
            const unverifiedPolicy = policies.find(
              (policy) =>
                policy.name === machine.name && !isVerified(policy) && !attention.includes(policy),
            );
            const releaseIdentity =
              running &&
              details?.cleanupAfter !== undefined &&
              state.sessions.some(
                (session) =>
                  session.name === machine.name && session.threadId === threadRef.threadId,
              )
                ? details.identity
                : undefined;
            return (
              <div key={machine.name} className="flex items-center gap-3 px-3 py-3">
                <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
                  <Monitor className="size-4" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          tabIndex={0}
                          className="truncate text-sm font-medium text-foreground"
                        />
                      }
                    >
                      {machine.name}
                    </TooltipTrigger>
                    <TooltipPopup>{machine.name}</TooltipPopup>
                  </Tooltip>
                  <VmDetails
                    status={machine.status}
                    origin={machine.adopted ? "adopted" : "managed"}
                    details={inventory.get(machine.name)}
                  />
                </div>
                {running && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          variant="outline"
                          size="icon-sm"
                          disabled={!canOperate || busy === machine.name}
                          aria-label={gt`Suspend ${{ name: machine.name }}`}
                          onClick={() => void suspendMachine(machine.name)}
                        />
                      }
                    >
                      {busy === machine.name ? <Spinner size="xs" /> : <Square />}
                    </TooltipTrigger>
                    <TooltipPopup>
                      <div className="flex max-w-60 flex-col gap-0.5">
                        <span>
                          <T context="verb, suspends a virtual machine">Suspend</T>
                        </span>
                        <span className="text-muted-foreground">
                          <T>Releases CPU and memory and disconnects all open views of this VM.</T>
                        </span>
                      </div>
                    </TooltipPopup>
                  </Tooltip>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canOperate || busy === machine.name}
                  aria-label={
                    running
                      ? gt`Open ${{ name: machine.name }}`
                      : gt`Start ${{ name: machine.name }}`
                  }
                  onClick={() => openMachine(machine.name)}
                >
                  {busy === machine.name ? (
                    <Spinner size="xs" />
                  ) : running ? (
                    <ArrowUpRight />
                  ) : (
                    <Play />
                  )}
                  {running
                    ? gt({ context: "verb, opens a virtual machine" })`Open`
                    : gt({ context: "verb, starts a virtual machine" })`Start`}
                </Button>
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={gt`Actions for ${{ name: machine.name }}`}
                      />
                    }
                  >
                    <MoreHorizontal />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {releaseIdentity && (
                      <MenuItem
                        disabled={!canOperate || busy !== null}
                        onClick={() => void suspendMachine(machine.name, releaseIdentity)}
                      >
                        <Timer /> <T>Release for cleanup</T>
                      </MenuItem>
                    )}
                    <VmInventoryActions details={details} {...inventoryActions} />
                    {unverifiedPolicy && (
                      <MenuItem
                        disabled={!inventoryActions.canMaintain}
                        onClick={() => selectAction(unverifiedPolicy, "keep")}
                      >
                        {unverifiedPolicy.policy === "temporary" ? (
                          <>
                            <Pin /> <T>Keep VM</T>
                          </>
                        ) : (
                          <>
                            <Unlink /> <T>Remove template designation</T>
                          </>
                        )}
                      </MenuItem>
                    )}
                    <MenuItem
                      disabled={
                        !canOperate ||
                        (!machine.adopted &&
                          (templateNames.has(machine.name.toLowerCase()) ||
                            inventory.get(machine.name)?.template))
                      }
                      onClick={() => setDeleteName(machine.name)}
                    >
                      {machine.adopted ? (
                        <>
                          <Unlink /> <T>Remove from CCode</T>
                        </>
                      ) : (
                        <>
                          <Trash2 /> <T>Delete VM</T>
                        </>
                      )}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
            );
          })}
        </DiscoveryList>
      )}
      {state.enabled && state.available && external.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {state.hostName
              ? gt`Discovered on ${{ host: state.hostName }}`
              : gt`Discovered Lume VMs`}
          </p>
          <DiscoveryList>
            {external
              .filter(
                (machine, index) =>
                  external.findIndex(
                    (entry) => entry.name.toLowerCase() === machine.name.toLowerCase(),
                  ) === index,
              )
              .map((machine) => {
                const ambiguous =
                  machine.status === "ambiguous" ||
                  external.filter(
                    (entry) => entry.name.toLowerCase() === machine.name.toLowerCase(),
                  ).length > 1;
                const details = ambiguous ? undefined : inventory.get(machine.name);
                const openable =
                  !ambiguous &&
                  details?.cleanupAfter === undefined &&
                  (machine.status === "stopped" || machine.status === "suspended");
                return (
                  <div key={machine.name} className="flex items-center gap-3 px-3 py-3">
                    <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
                      <Monitor className="size-4" />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium text-foreground">
                        {machine.name}
                      </span>
                      <VmDetails
                        status={ambiguous ? "ambiguous" : machine.status}
                        origin="discovered"
                        details={details}
                      />
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canOperate || !openable || busy !== null}
                      aria-label={gt`Open ${{ name: machine.name }} in CCode`}
                      onClick={() => setAdoptName(machine.name)}
                    >
                      {busy === machine.name ? <Spinner size="xs" /> : <ArrowUpRight />}
                      <T context="verb, opens a virtual machine">Open</T>
                    </Button>
                    {details?.identity && (
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={gt`Actions for ${{ name: machine.name }}`}
                            />
                          }
                        >
                          <MoreHorizontal />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <VmInventoryActions details={details} {...inventoryActions} />
                        </MenuPopup>
                      </Menu>
                    )}
                  </div>
                );
              })}
          </DiscoveryList>
        </div>
      )}
      {unknown.length > 0 && <DiscoveryList>{unknown.map(renderRecord)}</DiscoveryList>}
      <AlertDialog
        open={adoptName !== null}
        onOpenChange={(value) => {
          if (!value) setAdoptName(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Open <Var>{adoptName}</Var> in CCode?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                CCode starts the original VM. Changes inside it stay there. The desktop requires
                Cua's guest service. Remove it from CCode later to return it to the discovered list
                and keep its files.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              disabled={busy !== null}
              onClick={() => {
                if (adoptName) void adoptMachine(adoptName);
              }}
            >
              <T>Open in CCode</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <Dialog open={creating} onOpenChange={setCreating}>
        <WizardPopup>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void createMachine();
            }}
          >
            <WizardHeader
              title={
                draft.mode === "clone" ? gt`Clone a virtual machine` : gt`Create a virtual machine`
              }
              description={gt`A separate Mac for testing apps and agent control.`}
            />
            <WizardPanel>
              <div className="space-y-3">
                <Label htmlFor="vm-name">
                  <T>Virtual machine name</T>
                </Label>
                <Input
                  id="vm-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="native-tile-tests"
                  maxLength={64}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={nameError !== null}
                  aria-describedby={nameError ? "vm-name-help vm-name-error" : "vm-name-help"}
                />
                <p id="vm-name-help" className="text-xs text-muted-foreground">
                  <T>
                    Start with a letter or number. Use up to 64 letters, numbers, hyphens, or
                    underscores.
                  </T>
                </p>
                {nameError && (
                  <p id="vm-name-error" role="alert" className="text-xs text-destructive">
                    {nameError}
                  </p>
                )}
                <RadioGroup
                  aria-label={gt`Start the virtual machine from`}
                  value={draft.mode}
                  onValueChange={(value) => {
                    if (value === "fresh" || value === "template" || value === "clone") {
                      setDraft({ mode: value, source: null });
                    }
                  }}
                >
                  <label className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                    <Radio value="fresh" />
                    <T>Fresh macOS install</T>
                  </label>
                  <label className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                    <Radio value="template" />
                    <T>Create from template</T>
                  </label>
                  <label className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                    <Radio value="clone" />
                    <T>Clone an existing VM</T>
                  </label>
                </RadioGroup>
                {draft.mode !== "fresh" && (
                  <Select
                    value={draft.source?.identity ?? null}
                    onValueChange={(identity) => {
                      const choice = sources.find((entry) => entry.identity === identity);
                      if (choice?.identity && draft.mode !== "fresh") {
                        setDraft({
                          mode: draft.mode,
                          keep: draft.keep ?? false,
                          source: {
                            name: choice.name,
                            identity: choice.identity,
                            kind: draft.mode,
                          },
                        });
                      }
                    }}
                  >
                    <SelectTrigger
                      aria-label={draft.mode === "template" ? gt`Template` : gt`Source VM`}
                    >
                      <SelectValue
                        placeholder={
                          draft.mode === "template" ? gt`Choose a template` : gt`Choose a source VM`
                        }
                      >
                        {draft.source?.name}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {sources.map((entry) => (
                        <SelectItem key={entry.identity} value={entry.identity}>
                          {entry.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
                {draft.mode !== "fresh" && sources.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    {draft.mode === "template"
                      ? gt`No templates are ready. Mark a shut-down VM as a template from its actions menu.`
                      : gt`No VMs are ready to clone. The source must be shut down in Lume without saved memory.`}
                  </p>
                )}
                <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs text-muted-foreground">
                  {draft.mode === "fresh" ? (
                    <>
                      <p className="font-medium text-foreground">
                        <T>macOS Tahoe · 4 CPUs · 8 GB memory</T>
                      </p>
                      <p>
                        <T>First download: about 24 GB. Keep at least 60 GB of disk space free.</T>
                      </p>
                    </>
                  ) : (
                    <>
                      <p>
                        {draft.mode === "template"
                          ? gt`A template points to the current source VM. Each new VM is an independent copy.`
                          : gt`Make a one-off copy while keeping the source VM intact.`}
                      </p>
                      <p>
                        <T>
                          The copy includes the guest disk, apps, settings, and any credentials
                          stored inside it.
                        </T>
                      </p>
                    </>
                  )}
                </div>
                {draft.mode !== "fresh" && (
                  <div className="space-y-1">
                    <Label>
                      <T>Keep VM</T>
                      <Switch
                        checked={draft.keep ?? false}
                        onCheckedChange={(keep) =>
                          setDraft({ mode: draft.mode, source: draft.source, keep })
                        }
                      />
                    </Label>
                    {!draft.keep && (
                      <p className="text-xs text-muted-foreground">
                        {gt`CCode deletes unused or released copies after ${{ hours: TEMPORARY_VM_HOURS }} hours. Choose Keep VM to save your files.`}
                      </p>
                    )}
                  </div>
                )}
                {reusable && !sourceUnavailable && (
                  <div className="space-y-2 text-sm" role="status">
                    <p>{gt`Reuse ${{ name: reusable.name }} with its previous files and settings? Create a clean copy for isolation or first-run tests.`}</p>
                    <Button
                      type="button"
                      disabled={!canOperate || busy !== null}
                      onClick={() => {
                        setCreating(false);
                        openMachine(reusable.name, reusable.reuseIdentity);
                      }}
                    >
                      <Play /> <T>Reuse VM</T>
                    </Button>
                  </div>
                )}
                {sourceUnavailable && draft.source && (
                  <p role="alert" className="text-xs text-destructive">
                    <T>
                      The selected source is unavailable. Choose another or shut it down fully in
                      Lume.
                    </T>
                  </p>
                )}
                {currentError && (
                  <p role="alert" className="text-xs text-destructive">
                    {currentError}
                  </p>
                )}
              </div>
            </WizardPanel>
            <WizardFooter>
              <Button type="button" variant="outline" onClick={() => setCreating(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                type={reusable ? "button" : "submit"}
                variant={reusable ? "outline" : "default"}
                onClick={reusable ? () => void createMachine(true) : undefined}
                disabled={
                  busy !== null ||
                  !canOperate ||
                  !isValidName(name) ||
                  nameError !== null ||
                  sourceUnavailable
                }
              >
                {busy === name && <Spinner size="xs" />}
                {reusable ? (
                  <T>Create clean copy</T>
                ) : draft.mode === "clone" ? (
                  <T>Clone VM</T>
                ) : (
                  <T>Create VM</T>
                )}
              </Button>
            </WizardFooter>
          </form>
        </WizardPopup>
      </Dialog>
      <AlertDialog
        open={inventoryAction !== null}
        onOpenChange={(open) => {
          if (!open) setInventoryAction(null);
        }}
      >
        {inventoryAction && (
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {inventoryAction.action === "delete"
                  ? gt`Delete ${{ name: inventoryAction.name }} from Lume?`
                  : inventoryAction.action === "temporary"
                    ? gt`Schedule cleanup for ${{ name: inventoryAction.name }}?`
                    : inventoryAction.action === "template"
                      ? gt`Mark ${{ name: inventoryAction.name }} as a template?`
                      : inventoryAction.filesMissing
                        ? gt`Remove the record of ${{ name: inventoryAction.name }}?`
                        : gt`Keep ${{ name: inventoryAction.name }} as an ordinary VM?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {inventoryAction.location ? (
                  <T>
                    Host <Var>{inventoryAction.host}</Var> · Storage{" "}
                    <Var>{inventoryAction.location}</Var>
                  </T>
                ) : (
                  <T>
                    Host <Var>{inventoryAction.host}</Var>
                  </T>
                )}
                <br />
                {inventoryAction.action === "delete"
                  ? gt`This permanently removes the VM and all files inside it. Confirm that no other tools or workflows need this VM.`
                  : inventoryAction.action === "temporary"
                    ? gt`CCode will permanently delete this VM and its files after ${{ days: VIRTUAL_MACHINE_RETENTION_DAYS }} days, once it is shut down and idle. Use Keep VM before then to cancel. Choose this only for a VM you no longer need in other tools or workflows.`
                    : inventoryAction.action === "template"
                      ? gt`Future VMs can copy this source from the template picker. This keeps the existing VM and cancels any scheduled cleanup.`
                      : inventoryAction.filesMissing
                        ? gt`CCode forgets this VM and stops listing it. This deletes no files.`
                        : gt`This clears the template designation or scheduled cleanup and keeps the VM and its files.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                variant={inventoryAction.action === "delete" ? "destructive" : "default"}
                disabled={
                  busy !== null ||
                  (inventoryAction.action === "delete" ? !canRemoveExternal : !canSetPolicy)
                }
                onClick={() => void applyInventoryAction(inventoryAction)}
              >
                {inventoryAction.action === "delete"
                  ? gt`Permanently delete VM`
                  : inventoryAction.action === "temporary"
                    ? gt`Schedule cleanup`
                    : inventoryAction.action === "template"
                      ? gt`Mark as template`
                      : inventoryAction.filesMissing
                        ? gt`Remove record`
                        : gt`Keep VM`}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        )}
      </AlertDialog>
      <AlertDialog
        open={deleteName !== null}
        onOpenChange={(value) => {
          if (!value) setDeleteName(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteAdopted ? (
                <T>
                  Remove <Var>{deleteName}</Var> from CCode?
                </T>
              ) : (
                <T>
                  Delete <Var>{deleteName}</Var>?
                </T>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteAdopted ? (
                <T>
                  CCode stops managing this VM and suspends it if it's running. The VM and its files
                  stay in Lume.
                </T>
              ) : (
                <T>This permanently removes the virtual machine and all files inside it.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={deleteAdopted ? "default" : "destructive"}
              disabled={busy !== null}
              onClick={() => {
                if (deleteName) void deleteMachine(deleteName);
              }}
            >
              {deleteAdopted ? <T>Remove from CCode</T> : <T>Delete VM</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}
