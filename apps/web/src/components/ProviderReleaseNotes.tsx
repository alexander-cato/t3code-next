import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderReleaseNote,
  ServerProviderReleaseNotes,
} from "@t3tools/contracts/server";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { ExternalLinkIcon, ScrollTextIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { formatReleaseAge, keyReleaseNoteItems } from "./sidebar/SidebarUpdateReleaseNotes";
import { Button, type ButtonSize } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export interface ProviderReleaseNotesTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providerName: string;
}

function formatVersion(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

/** Vendor text stays text; backticks only switch to a code face. */
function NoteText({ text }: { readonly text: string }) {
  const parts = text.split("`");
  if (parts.length < 3 || parts.length % 2 === 0) return text;
  return parts.map((segment, index) =>
    index % 2 === 1 ? (
      // oxlint-disable-next-line react/no-array-index-key -- segments of one immutable string
      <code key={index} className="rounded-sm bg-muted px-1 font-mono">
        {segment}
      </code>
    ) : (
      segment
    ),
  );
}

function ExternalLink({ href, children }: { readonly href: string; readonly children: ReactNode }) {
  return (
    <a
      className="mt-1 inline-flex items-center gap-1 rounded-sm text-xs leading-5 text-muted-foreground underline-offset-2 outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      href={href}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0" strokeWidth={2} />
    </a>
  );
}

function ReleaseSection({ release }: { readonly release: ServerProviderReleaseNote }) {
  const gt = useGT();
  const m = useMessages();
  const omitted = Math.max(0, release.totalItems - release.items.length);
  return (
    <section className="border-t border-border/60 pt-3 first:border-t-0 first:pt-0">
      <h3 className="mb-1.5 text-xs leading-4 font-semibold text-foreground">
        {formatVersion(release.version)}
        {release.releasedAt ? (
          <span className="font-normal text-muted-foreground">
            {" · "}
            {formatReleaseAge(release.releasedAt, m)}
          </span>
        ) : null}
      </h3>
      {release.items.length > 0 ? (
        <ul className="space-y-1.5 pl-4 text-xs leading-5 text-foreground/90">
          {keyReleaseNoteItems(release.items).map(({ item, key }) => (
            <li className="list-disc break-words" key={key}>
              <NoteText text={item} />
            </li>
          ))}
        </ul>
      ) : release.totalItems === 0 ? (
        <p className="text-xs leading-5 text-muted-foreground">
          <T>No notes were published for this release.</T>
        </p>
      ) : null}
      <ExternalLink href={release.url}>
        {omitted === 0
          ? gt`View release on GitHub`
          : gt`${plural(
              { count: omitted },
              {
                one: part`${{ count: omitted }} more change on GitHub`,
                other: part`${{ count: omitted }} more changes on GitHub`,
              },
            )}`}
      </ExternalLink>
    </section>
  );
}

function StatusNote({ notes }: { readonly notes: ServerProviderReleaseNotes }) {
  switch (notes.status) {
    case "complete":
      return null;
    case "partial":
      return <T>Some release notes for this update are unavailable.</T>;
    case "unsupported":
      return <T>This provider does not publish release notes CCode can show here.</T>;
    case "rate-limited":
      return <T>GitHub is limiting requests from this machine. Try again in a few minutes.</T>;
    case "unavailable":
      return <T>Release notes could not be reached. Check the connection and try again.</T>;
  }
}

function ProviderReleaseNotesBody({ target }: { readonly target: ProviderReleaseNotesTarget }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.providerReleaseNotes({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId },
    }),
  );
  const notes = query.data;
  const canRetry =
    query.error !== null || notes?.status === "unavailable" || notes?.status === "rate-limited";

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>
            What's new in <Var>{target.providerName}</Var>
          </T>
        </DialogTitle>
        <DialogDescription>
          {notes?.offeredVersion && notes.installedVersion ? (
            <T>
              Every release after <Var>{formatVersion(notes.installedVersion)}</Var> through{" "}
              <Var>{formatVersion(notes.offeredVersion)}</Var>.
            </T>
          ) : notes?.offeredVersion ? (
            <T>
              Changes in <Var>{formatVersion(notes.offeredVersion)}</Var>.
            </T>
          ) : (
            <T>Changes in the offered update.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-3 pb-1">
          {notes === null && query.error === null ? (
            <p role="status" className="text-xs leading-5 text-muted-foreground">
              <T>Loading release notes…</T>
            </p>
          ) : null}
          {query.error !== null && notes === null ? (
            <p role="status" className="text-xs leading-5 text-muted-foreground">
              <T>Release notes could not be loaded from this machine.</T>
            </p>
          ) : null}
          {notes && notes.status !== "complete" ? (
            <p role="status" className="text-xs leading-5 text-muted-foreground">
              <StatusNote notes={notes} />
            </p>
          ) : null}
          {canRetry ? (
            <div>
              <Button
                size="xs"
                variant="outline"
                disabled={query.isPending}
                onClick={query.refresh}
              >
                <T>Try again</T>
              </Button>
            </div>
          ) : null}
          {notes?.releases.map((release) => (
            <ReleaseSection key={release.version} release={release} />
          ))}
          {notes?.historyUrl ? (
            <div className="border-t border-border/60 pt-2">
              <ExternalLink href={notes.historyUrl}>
                {notes.omittedReleaseCount > 0
                  ? gt`${plural(
                      { count: notes.omittedReleaseCount },
                      {
                        one: part`${{ count: notes.omittedReleaseCount }} older release on the vendor's site`,
                        other: part`${{ count: notes.omittedReleaseCount }} older releases on the vendor's site`,
                      },
                    )}`
                  : gt`All releases on the vendor's site`}
              </ExternalLink>
            </div>
          ) : null}
        </div>
      </DialogPanel>
    </>
  );
}

/** Notes load only while open, from the server that owns the CLI. */
export function ProviderReleaseNotesDialog({
  open,
  onOpenChange,
  target,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ProviderReleaseNotesTarget;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        {/* The popup unmounts while closed, so the notes are only fetched once it opens. */}
        <ProviderReleaseNotesBody target={target} />
      </DialogPopup>
    </Dialog>
  );
}

export function ProviderReleaseNotesTrigger({
  size = "xs",
  onClick,
}: {
  readonly size?: ButtonSize;
  readonly onClick: () => void;
}) {
  return (
    <Button type="button" size={size} variant="outline" onClick={onClick}>
      <ScrollTextIcon aria-hidden />
      <T>What's new</T>
    </Button>
  );
}
