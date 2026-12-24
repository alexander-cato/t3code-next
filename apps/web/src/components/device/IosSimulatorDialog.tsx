import { useAtomValue } from "@effect/atom-react";
import type {
  DeviceHostSummary,
  DeviceSummary,
  IosSimulatorCatalog,
  IosSimulatorInput,
} from "@t3tools/contracts/device";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { Ellipsis, Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "~/components/ui/select";
import { deviceEnvironment } from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

function Choice({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ id: string; name: string }>;
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <div className="grid gap-1 text-sm">
      {label}
      <Select
        value={value}
        onValueChange={(id) => {
          if (id) onChange(id);
        }}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue>{options.find((o) => o.id === value)?.name}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {options.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              {o.name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function IosSimulatorDialog({
  environmentId,
  host,
  device,
}: {
  environmentId: EnvironmentId;
  host: DeviceHostSummary;
  device?: DeviceSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(deviceEnvironment.iosSimulator.permissionAtom(environmentId));
  const command = useAtomCommand(deviceEnvironment.iosSimulator, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<IosSimulatorCatalog>([]);
  const [reservation, setReservation] = useState<string | null>(null);
  const [runtimeId, setRuntime] = useState("");
  const [modelId, setModel] = useState("");
  const [name, setName] = useState("");
  const [confirm, setConfirm] = useState<"delete" | "erase" | null>(null);
  const runtime = catalog.find((r) => r.id === runtimeId) ?? catalog[0];
  const model = runtime?.models.find((m) => m.id === modelId) ?? runtime?.models[0];
  const hostId = host.id;
  const run = async (input: IosSimulatorInput) => {
    setBusy(true);
    setError(null);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    if (input.type === "catalog") setCatalog(result.value);
    else setOpen(false);
  };
  if (!allowed) return null;
  const show = () => {
    setConfirm(null);
    setReservation(null);
    setError(null);
    setName(device?.name ?? "");
    setOpen(true);
    if (!device) {
      setCatalog([]);
      setRuntime("");
      setModel("");
      void run({ type: "catalog", hostId });
    }
  };
  const title = device || reservation ? gt`Manage iOS simulator` : gt`Create iOS simulator`;
  const submit = () => {
    if (reservation) {
      void run({ type: "forgetReservation", hostId, reservation });
    } else if (device) {
      if (device.orphaned) void run({ type: "retain", hostId, deviceId: device.id });
      else if (confirm) void run({ type: confirm, hostId, deviceId: device.id });
      else void run({ type: "rename", hostId, deviceId: device.id, name: name.trim() });
    } else if (runtime && model)
      void run({
        type: "create",
        hostId,
        name: name.trim() || model.name,
        runtime: runtime.id,
        model: model.id,
      });
  };
  return (
    <>
      {device ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Manage ${{ name: device.name }}`}
          onClick={show}
        >
          <Ellipsis />
        </Button>
      ) : (
        <Button variant="outline" size="sm" onClick={show}>
          <Plus />
          {gt`Create iOS simulator`} · {host.label}
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {device
                ? `${device.name} · ${device.version} · ${host.label} · ${device.id}`
                : host.label}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-4 text-sm">
              {reservation ? (
                <p className="break-all">{gt`Temporary · ${{ id: reservation }}`}</p>
              ) : device?.orphaned ? null : confirm ? (
                <p>
                  {confirm === "delete"
                    ? gt`Permanently delete this simulator and all its data?`
                    : gt`Erase all apps, settings, and data on this simulator?`}
                </p>
              ) : (
                <>
                  {!device &&
                    (runtime && model ? (
                      <>
                        <Choice
                          label={gt`Runtime`}
                          options={catalog}
                          value={runtime.id}
                          onChange={(id) => {
                            setRuntime(id);
                            setModel("");
                          }}
                        />
                        <Choice
                          label={gt`Device model`}
                          options={runtime.models}
                          value={model.id}
                          onChange={setModel}
                        />
                      </>
                    ) : busy ? (
                      gt`Loading simulators…`
                    ) : error ? null : (
                      gt`Install an iOS runtime in Xcode to create a simulator.`
                    ))}
                  {!device &&
                    runtime?.orphanedReservations?.map((id) => (
                      <Button
                        key={id}
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => setReservation(id)}
                      >
                        {gt`Keep`} · {gt`Temporary · ${{ id: id.slice(0, 8) }}`}
                      </Button>
                    ))}
                  {(device || model) && (
                    <label className="grid gap-1">
                      {gt`Name`}
                      <Input
                        maxLength={100}
                        disabled={busy}
                        value={name}
                        placeholder={model?.name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </label>
                  )}
                  {device && (
                    <div className="flex gap-2">
                      <Button
                        variant="destructive-outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setError(null);
                          setConfirm("erase");
                        }}
                      >{gt`Erase…`}</Button>
                      <Button
                        variant="destructive-outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setError(null);
                          setConfirm("delete");
                        }}
                      >{gt`Delete…`}</Button>
                    </div>
                  )}
                </>
              )}
              {error && (
                <p role="alert" className="text-destructive-foreground">
                  {error}
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setOpen(false)}
            >{gt`Cancel`}</Button>
            <Button
              variant={confirm ? "destructive" : "default"}
              disabled={
                busy ||
                (!reservation &&
                  !device?.orphaned &&
                  !confirm &&
                  (name.trim().startsWith("-") ||
                    (device ? !name.trim() || name.trim() === device.name : !model)))
              }
              onClick={submit}
            >
              {device?.orphaned || reservation
                ? gt`Keep`
                : confirm === "delete"
                  ? gt`Delete`
                  : confirm === "erase"
                    ? gt`Erase`
                    : device
                      ? gt`Rename`
                      : gt`Create`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
