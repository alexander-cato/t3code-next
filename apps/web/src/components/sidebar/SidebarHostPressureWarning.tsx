import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hostReportsMoveBlockers, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import {
  hostPressureAdvice,
  hostPressureProcessDetail,
  hostPressureProcessName,
} from "@t3tools/client-runtime/host-pressure-copy";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  hostPressureDismissalClock,
  hostPressureExplanation,
  hostPressureSummary,
  hostPressureTitle,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type HostPressureProcess,
  hostPressureProcesses,
} from "@t3tools/contracts/resourceTelemetry";
import { useNavigate, Link } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { CalendarClockIcon, CircleCheckIcon, ClockIcon, TriangleAlertIcon } from "lucide-react";
import { memo, useId, useState, useSyncExternalStore } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { formatBytes } from "../../lib/formatBytes";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../../state/threadHandoff";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Visible warnings, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "t3code:host-pressure-dismissals";

export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const m = useMessages();
  const { isMobile } = useSidebarMobile();
  const dismissLabelId = useId();
  const configs = useServerConfigs();
  const pressures = useAtomValue(environmentHostPressureAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  const clock = hostPressureDismissalClock(dismissals);
  const now = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = pressures.get(environmentId);
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    if (!connected || pressure === undefined) return [];
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    return kinds.length > 0
      ? [{ environmentId, label: config.environment.label, pressure, kinds }]
      : [];
  });
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const only = strained.length === 1 ? strained[0]! : null;
  if (strained.length === 0) {
    if (open) setOpen(false);
    return null;
  }
  // One icon in the rail, so warnings never shift the thread list.
  const title = m(
    only === null ? hostPressureSummary(strained) : hostPressureTitle(only.kinds[0]!, only.label),
  );
  const topUsage = only === null ? null : topProcessUsage(gt, only.kinds[0]!, only.pressure);
  const fullTitle = topUsage === null ? title : `${title} · ${topUsage}`;
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) => {
    close();
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  };
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={fullTitle}
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                />
              }
            />
          }
          label={fullTitle}
          side={isMobile ? "bottom" : "right"}
        >
          <span className="inline-flex text-warning-foreground">
            <TriangleAlertIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        {/* Focusing the first gauge would open its tooltip over the list. */}
        <PopoverPopup
          side={isMobile ? "bottom" : "right"}
          align="end"
          width="md"
          initialFocus={false}
        >
          {only === null ? (
            <MachinesDetails strained={strained} onNavigate={close} />
          ) : (
            <>
              <KindExplanations
                kinds={only.kinds}
                pressure={only.pressure}
                machineName={only.label}
              />
              <MachineUsage
                environmentId={only.environmentId}
                pressure={only.pressure}
                onNavigate={close}
              />
            </>
          )}
          <div
            role="group"
            aria-labelledby={dismissLabelId}
            className="mt-3 border-t border-border/60 pt-2"
          >
            <p id={dismissLabelId} className="text-xs text-muted-foreground">
              <T>Dismiss notice</T>
            </p>
            <div className="-mx-2 mt-1 flex flex-col">
              {canHideUntilClear ? (
                <Button variant="ghost" size="compact" onClick={() => hide("untilClear")}>
                  <CircleCheckIcon />
                  <span className="me-auto">
                    <T>Until it clears</T>
                  </span>
                </Button>
              ) : null}
              <Button variant="ghost" size="compact" onClick={() => hide("hour")}>
                <ClockIcon />
                <span className="me-auto">
                  <T>For 1 hour</T>
                </span>
              </Button>
              <Button variant="ghost" size="compact" onClick={() => hide("tomorrow")}>
                <CalendarClockIcon />
                <span className="me-auto">
                  <T>Until tomorrow</T>
                </span>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
}) {
  const m = useMessages();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      <PopoverTitle>
        <span className="wrap-anywhere">{m(hostPressureTitle(kind, props.machineName))}</span>
      </PopoverTitle>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {m(hostPressureExplanation(kind, props.pressure, formatBytes))}
      </p>
    </div>
  ));
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onNavigate: () => void;
}) {
  const m = useMessages();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 border-t border-border/60 pt-2">
          <p dir="auto" className="truncate text-xs font-medium">
            {entry.label}
          </p>
          {kinds.length > 1 ? (
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {entry.kinds.map((kind) => m(hostPressureTitle(kind, null))).join(" · ")}
            </p>
          ) : null}
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <p className="mt-1 text-2xs text-muted-foreground">
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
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
function topProcessUsage(gt: GT, kind: HostPressureKind, pressure: HostPressure): string | null {
  const top = hostPressureProcesses(pressure)[0];
  // With a full disk in the title, naming a heavy process would blame it for the disk.
  if (top === undefined || kind === "disk") return null;
  return `${top.name} ${hostPressureAgentUsage(gt, top, hostPressureRanking(pressure))}`;
}

function useProcessName(environmentId: EnvironmentId, process: HostPressureProcess) {
  const m = useMessages();
  const { threadId } = process;
  const thread = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(environmentId, threadId),
  );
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
            {rankedBy === "memory" ? gt`Using the most memory` : gt`Using the most CPU`}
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
    : gt`${plural({ count: agent.cpuCores }, { one: part`${{ count: agent.cpuCores }} core`, other: part`${{ count: agent.cpuCores }} cores` })}`;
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
  const thread = useQuietThreadShell(threadRef);
  const name = useProcessName(props.environmentId, process);
  const forceStop = useForceStopThread(props.environmentId);
  const detail = hostPressureProcessDetail(process, name, useMessages());
  const reportsBlockers = hostReportsMoveBlockers(useServerConfigs().get(props.environmentId));
  const canMove =
    useAtomValue(canMoveThreadsAtom(props.environmentId)) &&
    reportsBlockers &&
    thread !== null &&
    threadCanMoveNow(thread);
  return (
    <li className="flex min-w-0 items-start gap-2 text-xs">
      <div className="min-w-0 flex-1">
        <p dir={textDirection(name)} className="truncate">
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
              <span dir={textDirection(name)} className="truncate">
                {name}
              </span>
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
        {threadRef !== null && process.kind === "agent" && canMove ? (
          <PopoverClose
            render={<InlineButton tone="muted" />}
            onClick={() => openThreadHandoffDialog(threadRef)}
          >
            <T>Move</T>
          </PopoverClose>
        ) : null}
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
