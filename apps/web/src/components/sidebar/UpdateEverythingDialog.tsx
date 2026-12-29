import { useAtomValue } from "@effect/atom-react";
import { countUpdateThreads, UPDATE_RESTART_NOTICE } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ChevronRightIcon, ScrollTextIcon } from "lucide-react";
import { msg, T, useGT, useMessages, plural, part, Var } from "gt-react";
import { Fragment, type ReactNode, type RefObject, useRef, useState } from "react";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { ServerUpdateErrorText } from "../ServerUpdateAction";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { ProviderReleaseNotesDialog } from "../ProviderReleaseNotes";
import type { UpdateEverythingProvider, UpdateEverythingRow } from "./updateEverything.logic";
import * as Atom from "effect/reactivity/Atom";

const updateThreadCountsAtom = environmentAtomList(
  "update-everything-running-threads",
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      countUpdateThreads(
        get(environmentThreadShells.environmentThreadsAtom(environmentId)),
        get(serverEnvironment.configValueAtom(environmentId)),
      ),
    ).pipe(
      Atom.withEquality<ReturnType<typeof countUpdateThreads>>(
        (a, b) => a.running === b.running && a.automatic === b.automatic,
      ),
    ),
  ),
);

interface UpdateEverythingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly version: string | null;
  /** `version` is where servers move to; this app has no update in this run. */
  readonly serversOnly?: boolean;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
  readonly restarts: ReadonlyArray<EnvironmentId>;
  readonly onConfirm: () => void;
  readonly onIdleInstall?: () => void;
  /** Overrides the "Update N machines?" title, for an update-track switch. */
  readonly title?: string;
  readonly confirmLabel?: string;
  readonly notes?: ReadonlyArray<string>;
  readonly releaseNotes?: ReactNode;
  /** Shown in place of running-thread counts; disables the confirm button. */
  readonly disabledReason?: string | null;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy?: boolean;
  /** Machines are still looking for provider updates, so more rows can appear. */
  readonly checking?: boolean;
}

type UpdateEverythingDialogContentProps = Omit<
  UpdateEverythingDialogProps,
  "open" | "onOpenChange"
> & {
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
};

export function UpdateEverythingDialog({
  open,
  onOpenChange,
  ...content
}: UpdateEverythingDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <AlertDialogPopup
        className="sm:max-w-xl"
        initialFocus={cancelRef}
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <UpdateEverythingDialogContent {...content} cancelRef={cancelRef} />
      </AlertDialogPopup>
    </AlertDialog>
  );
}

const APP_LABELS = {
  "this-app": msg("This app"),
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
} as const;

function UpdateEverythingDialogContent({
  version,
  serversOnly = false,
  providerCount,
  rows,
  restarts,
  onConfirm,
  onIdleInstall,
  cancelRef,
  title,
  confirmLabel,
  notes = [],
  releaseNotes = null,
  disabledReason = null,
  busy = false,
  checking = false,
}: UpdateEverythingDialogContentProps) {
  const gt = useGT();
  const m = useMessages();
  const counts = useAtomValue(updateThreadCountsAtom(environmentIdsKey(restarts)));
  const running = counts.reduce((sum, count) => sum + count.running, 0);
  const automatic = counts.reduce((sum, count) => sum + count.automatic, 0);
  const runningByMachine = new Map(restarts.map((id, index) => [id, counts[index]!.running]));
  const updating = rows.filter((row) => row.app !== null || row.providers.length > 0);
  const incomplete = updating.some(
    (row) =>
      row.app !== null &&
      (row.app === "desktop-app" ||
        row.environmentId === null ||
        !runningByMachine.has(row.environmentId)),
  );
  const skipped = rows.filter((row) => row.skipped !== null);
  const hasNothingToUpdate = title === undefined && updating.length === 0;
  const hasBody =
    notes.length > 0 || updating.length > 0 || skipped.length > 0 || releaseNotes !== null;

  return (
    <>
      <AlertDialogHeader className="shrink-0">
        <AlertDialogTitle>
          {title ??
            (updating.length === 0
              ? checking
                ? gt`Checking for updates…`
                : skipped.length > 0
                  ? gt`Nothing to update`
                  : gt`Up to date`
              : gt`${plural(
                  { count: updating.length },
                  {
                    one: part`Update ${{ count: updating.length }} machine?`,
                    other: part`Update ${{ count: updating.length }} machines?`,
                  },
                )}`)}
        </AlertDialogTitle>
        {!hasNothingToUpdate ? (
          <AlertDialogDescription>
            {version === null ? null : serversOnly ? (
              // Servers move to this app's version, which is not always the newest release.
              <T>
                Servers to{" "}
                <span className="font-mono text-xs">
                  <Var>{version}</Var>
                </span>
              </T>
            ) : (
              <>
                CCode <span className="font-mono text-xs">{version}</span>
              </>
            )}
            {version !== null && providerCount > 0 ? " · " : null}
            {providerCount > 0
              ? gt`${plural(
                  { count: providerCount },
                  {
                    one: part`${{ count: providerCount }} provider update`,
                    other: part`${{ count: providerCount }} provider updates`,
                  },
                )}`
              : null}
            {checking
              ? `${version !== null || providerCount > 0 ? " · " : ""}${gt`Checking for more…`}`
              : null}
          </AlertDialogDescription>
        ) : null}
      </AlertDialogHeader>
      {hasBody ? (
        <ScrollArea scrollFade>
          <div className="flex flex-col gap-3 px-6 pb-4">
            {notes.map((note) => (
              <p key={note} className="text-muted-foreground text-sm wrap-anywhere">
                {note}
              </p>
            ))}
            {/* Machine names truncate first. Provider lists wrap between names, never inside one. */}
            {updating.length > 0 ? (
              <div
                role="table"
                className="grid grid-cols-[minmax(4rem,max-content)_max-content_minmax(min-content,1fr)_max-content] gap-x-4 text-sm"
              >
                <div
                  role="row"
                  className="col-span-full grid grid-cols-subgrid border-b pb-1.5 text-muted-foreground text-xs"
                >
                  <span role="columnheader">
                    <T>Machine</T>
                  </span>
                  <span role="columnheader">CCode</span>
                  <span role="columnheader">
                    <T>Providers</T>
                  </span>
                  <span role="columnheader" />
                </div>
                {updating.map((row) => (
                  <div
                    key={row.environmentId ?? "this-app"}
                    role="row"
                    className="col-span-full grid grid-cols-subgrid border-b border-border/50 py-1.5 last:border-b-0"
                  >
                    <span role="cell" className="max-w-32 min-w-0">
                      <span className="sr-only">{row.label}</span>
                      <MiddleTruncate value={row.label} aria-hidden />
                    </span>
                    <span role="cell">
                      {row.app !== null ? m(APP_LABELS[row.app]) : null}
                      {row.app === null && row.skipped !== null ? (
                        <span className="text-muted-foreground">
                          <T>Skipped</T>
                        </span>
                      ) : null}
                      {row.app === "this-app" ? (
                        <span className="block text-muted-foreground text-xs">
                          <T>restarts last</T>
                        </span>
                      ) : null}
                    </span>
                    <span role="cell">
                      {row.providers.map((provider, index) => (
                        <Fragment key={provider.instanceId}>
                          {row.environmentId === null ? (
                            <span className="whitespace-nowrap">{provider.name}</span>
                          ) : (
                            <ProviderReleaseNotesLink
                              environmentId={row.environmentId}
                              provider={provider}
                            />
                          )}
                          {index < row.providers.length - 1 ? ", " : null}
                        </Fragment>
                      ))}
                    </span>
                    <span role="cell" className="text-right">
                      {row.environmentId !== null ? (
                        <RunningThreads count={runningByMachine.get(row.environmentId) ?? 0} />
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {skipped.length > 0 ? (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground data-panel-open:[&_svg]:rotate-90">
                  <ChevronRightIcon className="size-3.5 transition-transform" aria-hidden />
                  {gt`${plural(
                    { count: skipped.length },
                    {
                      one: part`${{ count: skipped.length }} skipped`,
                      other: part`${{ count: skipped.length }} skipped`,
                    },
                  )}`}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="grid grid-cols-[minmax(0,max-content)_1fr] gap-x-3 gap-y-0.5 pt-1.5 ps-4.5 text-muted-foreground text-xs">
                    {skipped.map((row) => (
                      <Fragment key={row.environmentId ?? "this-app"}>
                        <span className="max-w-32 min-w-0">
                          <MiddleTruncate value={row.label} />
                        </span>
                        <span className="wrap-anywhere">
                          <ServerUpdateErrorText message={row.skipped ?? ""} />
                        </span>
                      </Fragment>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : null}
            {releaseNotes !== null ? (
              <section aria-label={gt`Update release notes`} className="border-t pt-3">
                {releaseNotes}
              </section>
            ) : null}
          </div>
        </ScrollArea>
      ) : null}
      <AlertDialogFooter>
        {disabledReason !== null ? (
          <p className="self-center text-sm max-sm:order-1 max-sm:text-center sm:flex-1">
            {disabledReason}
          </p>
        ) : running > 0 ? (
          <div className="w-full space-y-1 text-sm max-sm:order-1">
            <p className="font-medium">
              {gt`${plural(
                { count: running },
                {
                  one: part`${{ count: running }} running thread will be interrupted.`,
                  other: part`${{ count: running }} running threads will be interrupted.`,
                },
              )}`}
            </p>
            <p className="text-muted-foreground">
              {automatic === 0
                ? gt`Auto-resume is off or unavailable. Check these threads after restart before continuing manually.`
                : automatic === running
                  ? gt`CCode will try to resume eligible threads automatically after restart. Threads that need your input or provider confirmation stay paused.`
                  : gt`Auto-resume is enabled for ${{ automatic }} of ${{ running }} shown. After restart, check paused threads for pending requests or unconfirmed work.`}
              {incomplete
                ? ` ${gt`Other threads on these machines may also be interrupted.`}`
                : null}
            </p>
          </div>
        ) : updating.some((row) => row.app !== null) ? (
          <p className="w-full text-sm text-muted-foreground max-sm:order-1">
            {m(UPDATE_RESTART_NOTICE)}
          </p>
        ) : null}
        <AlertDialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </AlertDialogClose>
        {onIdleInstall && !busy && !checking && disabledReason === null ? (
          <Button variant="outline" onClick={onIdleInstall}>
            <T>Update this app when idle</T>
          </Button>
        ) : null}
        <Button
          disabled={disabledReason !== null || busy || hasNothingToUpdate}
          onClick={onConfirm}
        >
          {confirmLabel ?? gt({ context: "verb, confirms the update" })`Update`}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

function ProviderReleaseNotesLink({
  environmentId,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: UpdateEverythingProvider;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={gt`What's new in ${{ provider: provider.name }}`}
        className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm underline decoration-dotted underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setOpen(true)}
      >
        {provider.name}
        <ScrollTextIcon aria-hidden className="size-3 text-muted-foreground" />
      </button>
      <ProviderReleaseNotesDialog
        open={open}
        onOpenChange={setOpen}
        target={{ environmentId, instanceId: provider.instanceId, providerName: provider.name }}
      />
    </>
  );
}

function RunningThreads({ count }: { readonly count: number }) {
  const gt = useGT();
  return count > 0 ? (
    <span className="whitespace-nowrap text-warning">
      {gt`${plural(
        { count: count },
        {
          one: part`${{ count }} running`,
          other: part`${{ count }} running`,
        },
      )}`}
    </span>
  ) : null;
}
