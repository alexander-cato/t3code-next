import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, GaugeIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

function tightestWindow(entry: ProviderInstanceEntry, model: string | null, now: number) {
  const limits = entry.snapshot.usageLimits;
  if (!limits || limits.needsUsageAccess) return undefined;
  let tightest: ServerProviderUsageWindow | undefined;
  for (const window of limits.windows) {
    if (window.resetsAt && Date.parse(window.resetsAt) <= now) continue;
    if (model && window.modelIds && !window.modelIds.includes(model)) continue;
    if (entry.driverKind === "claudeAgent" && !windowLimitsModel(window, model)) continue;
    if (model && window.providerIds && !window.providerIds.includes(model.split("/")[0] ?? "")) {
      continue;
    }
    if (!tightest || window.usedPercent > tightest.usedPercent) tightest = window;
  }
  return tightest;
}

export function ThreadAccountMenu({
  active,
  entries,
  model,
  disabled,
  restartsRun,
  onSelect,
}: {
  readonly active: ProviderInstanceEntry;
  readonly entries: readonly ProviderInstanceEntry[];
  readonly model: string | null;
  readonly disabled: boolean;
  readonly restartsRun: boolean;
  readonly onSelect: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const tightest = tightestWindow(active, model, now);
  const accounts = entries.filter(
    (entry) =>
      entry.driverKind === active.driverKind &&
      (entry.instanceId === active.instanceId || isProviderInstancePickerReady(entry)),
  );
  if (accounts.length < 2 && !tightest) return null;

  const usageLabel = (window: ServerProviderUsageWindow) =>
    gt`${{ percent: Math.floor(window.usedPercent) }}% used · ${{ window: window.label }}`;

  return (
    <div className="shrink-0 [-webkit-app-region:no-drag]">
      <Menu>
        <MenuTrigger
          render={<Button variant="ghost" size="xs" />}
          aria-label={gt`Provider accounts and usage`}
          title={tightest ? usageLabel(tightest) : active.displayName}
        >
          <GaugeIcon className={cn(tightest && tightest.usedPercent >= 80 && "text-warning")} />
          <span className="max-w-32 truncate max-sm:hidden @max-[36rem]/chat-header:hidden">
            {active.displayName}
          </span>
          {tightest ? (
            <span className="tabular-nums">{Math.floor(tightest.usedPercent)}%</span>
          ) : null}
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="end" width="content">
          {accounts.map((entry) => {
            const selected = entry.instanceId === active.instanceId;
            const targetModel = entry.models.find(({ slug }) => slug === model)?.slug;
            const usage = tightestWindow(entry, model, now);
            return (
              <MenuItem
                key={entry.instanceId}
                disabled={!selected && (disabled || !targetModel)}
                onClick={() => {
                  if (!selected && targetModel) onSelect(entry.instanceId, targetModel);
                }}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="max-w-64 truncate">{entry.displayName}</span>
                  {entry.snapshot.auth.label || usage ? (
                    <span className="text-xs text-muted-foreground">
                      {[entry.snapshot.auth.label, usage && usageLabel(usage)]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  ) : null}
                  {!selected && restartsRun && !disabled && targetModel ? (
                    <span className="text-xs text-muted-foreground">
                      {gt`Switch and restart current turn`}
                    </span>
                  ) : null}
                </div>
                {selected ? <CheckIcon aria-label={gt`Current account`} /> : null}
              </MenuItem>
            );
          })}
        </MenuPopup>
      </Menu>
    </div>
  );
}
