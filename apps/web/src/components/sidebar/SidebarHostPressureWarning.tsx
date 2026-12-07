import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  hostPressureAdvice,
  hostPressureProcessDetail,
  hostPressureProcessName,
} from "@t3tools/client-runtime/host-pressure-copy";
import {
  type EnvironmentId,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type HostPressureProcess,
  hostPressureProcesses,
  hostPressureRanking,
  severeHostPressureKinds,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { memo, useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
};

/** Only severe pressure earns a warning: a machine that is merely busy is working as intended. */
export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = config.hostPressure;
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    return connected && pressure !== undefined && severeHostPressureKinds(pressure).length > 0
      ? [{ environmentId, label: config.environment.label, pressure }]
      : [];
  });
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const only = strained.length === 1 ? strained[0]! : null;
  if (strained.length === 0) return null;
  // One notice however many machines are strained, so the sidebar never fills with warnings.
  const pillTitle =
    only === null
      ? machinesTitle(gt, strained)
      : kindTitle(
          gt,
          severeHostPressureKinds(only.pressure)[0]!,
          configs.size > 1 ? only.label : null,
        );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="warning-outline"
            size="compact"
            data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
            className="w-full shrink-0 justify-start"
          />
        }
      >
        <TriangleAlertIcon />
        <span className="min-w-0 truncate">
          {pillTitle}
          {only === null ? null : <TopProcess pressure={only.pressure} />}
        </span>
      </PopoverTrigger>
      {/* Focusing the first gauge would open its tooltip over the list. */}
      <PopoverPopup side="top" align="start" width="md" initialFocus={false}>
        {only === null ? (
          <MachinesDetails strained={strained} onNavigate={close} />
        ) : (
          <>
            <KindExplanations
              kinds={severeHostPressureKinds(only.pressure)}
              pressure={only.pressure}
              machineName={configs.size > 1 ? only.label : null}
            />
            <MachineUsage
              environmentId={only.environmentId}
              pressure={only.pressure}
              onNavigate={close}
            />
          </>
        )}
      </PopoverPopup>
    </Popover>
  );
});

/** Overload covers both CPU and storage stalls, which share one title. */
const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);

function machinesTitle(gt: GT, strained: ReadonlyArray<Strained>): string {
  const count = strained.length;
  const groups = new Set(
    strained.map((entry) => titleGroup(severeHostPressureKinds(entry.pressure)[0]!)),
  );
  if (groups.size > 1) return gt("{count} machines need attention", { count });
  switch ([...groups][0]!) {
    case "memory":
      return gt("Memory is slowing agents on {count} machines", { count });
    case "disk":
      return gt("{count} machines are almost out of disk space", { count });
    default:
      return gt("{count} machines are overloaded", { count });
  }
}

function kindTitle(gt: GT, kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null
        ? gt("Memory is slowing agents down")
        : gt("Memory is slowing agents on {name}", { name });
    case "disk":
      return name === null
        ? gt("Almost out of disk space")
        : gt("{name} is almost out of disk space", { name });
    case "cpu":
    case "io":
      return name === null ? gt("Machine overloaded") : gt("{name} is overloaded", { name });
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
function kindExplanation(gt: GT, kind: HostPressureKind, pressure: HostPressure | null): string {
  switch (kind) {
    case "memory":
      return gt(
        "Agents keep waiting while the system frees up memory, so they may stop responding.",
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? gt("Agents fail once the disk is full. Remove worktrees you no longer need.")
        : gt(
            "{free} left where CCode keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.",
            { free: formatBytes(pressure.diskFreeBytes) },
          );
    case "cpu":
      return gt("Work waits for a free CPU most of the time, so agents and builds run slowly.");
    case "io":
      return gt("Work waits on disk reads and writes most of the time, so agents run slowly.");
  }
}

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
}) {
  const gt = useGT();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      <PopoverTitle>{kindTitle(gt, kind, props.machineName)}</PopoverTitle>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {kindExplanation(gt, kind, props.pressure)}
      </p>
    </div>
  ));
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const kinds = (["memory", "disk", "cpu", "io"] as const).filter((kind) =>
    props.strained.some((entry) => entry.pressure[kind] === "severe"),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 border-t border-border/60 pt-2">
          <p className="truncate text-xs font-medium">{entry.label}</p>
          {kinds.length > 1 ? (
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {severeHostPressureKinds(entry.pressure)
                .map((kind) => kindTitle(gt, kind, null))
                .join(" · ")}
            </p>
          ) : null}
          <MachineUsage
            environmentId={entry.environmentId}
            pressure={entry.pressure}
            onNavigate={props.onNavigate}
          />
        </section>
      ))}
    </>
  );
}

/** The largest user's command, so the warning says what is wrong before it is opened. */
function TopProcess({ pressure }: { readonly pressure: HostPressure }) {
  const gt = useGT();
  const top = hostPressureProcesses(pressure)[0];
  // With a full disk in the title, naming a heavy process would blame it for the disk.
  if (top === undefined || severeHostPressureKinds(pressure)[0] === "disk") return null;
  return ` · ${top.name} ${hostPressureAgentUsage(gt, top, hostPressureRanking(pressure))}`;
}

function useProcessName(environmentId: EnvironmentId, process: HostPressureProcess) {
  const m = useMessages();
  const { threadId } = process;
  const thread = useThreadShell(threadId === null ? null : scopeThreadRef(environmentId, threadId));
  return hostPressureProcessName(process, thread?.title ?? null, m);
}

/** Live gauges, what is using the machine, and what to do about the largest of them. */
function MachineUsage(props: {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const rankedBy = hostPressureRanking(props.pressure);
  const processes = hostPressureProcesses(props.pressure);
  const top = processes[0];
  return (
    <>
      <div className="-mx-4 mt-1">
        <ThreadDetailsMachineLoad environmentId={props.environmentId} />
      </div>
      {top === undefined ? null : (
        <>
          <p className="text-2xs font-medium text-muted-foreground">
            {rankedBy === "memory" ? gt("Using the most memory") : gt("Using the most CPU")}
          </p>
          <ul className="mt-1.5 flex flex-col gap-2">
            {processes.map((process) => (
              <HostPressureProcessRow
                key={`${process.kind}:${process.threadId ?? process.name}`}
                environmentId={props.environmentId}
                process={process}
                rankedBy={rankedBy}
                onNavigate={props.onNavigate}
              />
            ))}
          </ul>
          <Advice environmentId={props.environmentId} process={top} />
        </>
      )}
      <div className="mt-3">
        <Button
          size="xs"
          variant="outline"
          render={
            <Link
              to="/settings/diagnostics"
              search={{ machine: props.environmentId }}
              onClick={props.onNavigate}
            />
          }
        >
          <T>View diagnostics</T>
        </Button>
      </div>
    </>
  );
}

function Advice(props: {
  readonly environmentId: EnvironmentId;
  readonly process: HostPressureProcess;
}) {
  const name = useProcessName(props.environmentId, props.process);
  const advice = hostPressureAdvice(props.process, name, useMessages());
  return advice === null ? null : <p className="mt-2.5 text-xs">{advice}</p>;
}

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: GT,
  agent: HostPressureAgent | HostPressureProcess,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes ?? 0)
    : gt("{count, plural, one {{count} core} other {{count} cores}}", { count: agent.cpuCores });
}

function HostPressureProcessRow(props: {
  readonly environmentId: EnvironmentId;
  readonly process: HostPressureProcess;
  readonly rankedBy: "memory" | "cpu";
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { process } = props;
  const { threadId } = process;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const name = useProcessName(props.environmentId, process);
  const forceStop = useForceStopThread(props.environmentId);
  const detail = hostPressureProcessDetail(process, name, useMessages());
  return (
    <li className="flex min-w-0 items-start gap-2 text-xs">
      <div className="min-w-0 flex-1">
        <p className="truncate">
          {threadRef === null ? (
            name
          ) : (
            <InlineButton
              className="max-w-full"
              onClick={() => {
                props.onNavigate();
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(threadRef),
                });
              }}
            >
              <span className="truncate">{name}</span>
            </InlineButton>
          )}
        </p>
        {detail === null ? null : (
          <p className="truncate text-2xs text-muted-foreground">{detail}</p>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end">
        <span className="text-muted-foreground tabular-nums">
          {hostPressureAgentUsage(gt, process, props.rankedBy)}
        </span>
        {threadId !== null && process.kind === "agent" && forceStop.canForceStop ? (
          <InlineButton
            tone="muted"
            disabled={forceStop.stoppingThreadId === threadId}
            onClick={() => void forceStop.forceStopThread(threadId)}
          >
            {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
          </InlineButton>
        ) : null}
      </div>
    </li>
  );
}
