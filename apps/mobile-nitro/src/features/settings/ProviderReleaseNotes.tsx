import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider, ServerProviderReleaseNotes } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActionRow, Note, TextBlock } from "./controls.tsx";

function formatVersion(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

// The server builds these from GitHub constants, but a paired server is still untrusted input.
function openWebUrl(url: string): void {
  if (/^https?:\/\//i.test(url)) openUrl(url);
}

function statusText(notes: ServerProviderReleaseNotes, m: MessageResolver): string | null {
  switch (notes.status) {
    case "complete":
      return null;
    case "partial":
      return m(msg("Some release notes for this update are unavailable."));
    case "unsupported":
      return m(msg("This provider does not publish release notes CCode can show here."));
    case "rate-limited":
      return m(msg("GitHub is limiting requests from this machine. Try again in a few minutes."));
    case "unavailable":
      return m(msg("Release notes could not be reached. Check the connection and try again."));
  }
}

function ReleaseNotesContent(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}) {
  const m = useMessages();
  const atom = serverEnvironment.providerReleaseNotes({
    environmentId: props.environmentId,
    input: { instanceId: props.provider.instanceId },
  });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const retry = <ActionRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={refresh} />;
  const notes = AsyncResult.getOrElse(result, () => null);
  if (notes === null) {
    return AsyncResult.isFailure(result) ? (
      <View>
        <Note>{m(msg("Release notes could not be loaded from this machine."))}</Note>
        {retry}
      </View>
    ) : (
      <Note>{m(msg("Loading release notes…"))}</Note>
    );
  }
  const status = statusText(notes, m);
  const historyUrl = notes.historyUrl;
  return (
    <View>
      {status === null ? null : <Note>{status}</Note>}
      {notes.status === "unavailable" || notes.status === "rate-limited" ? retry : null}
      {notes.releases.map((release) => {
        const omitted = release.totalItems - release.items.length;
        return (
          <View key={release.version}>
            <TextBlock
              title={formatVersion(release.version)}
              lines={[
                ...release.items.map((item) => `• ${item.replaceAll("`", "")}`),
                release.totalItems === 0
                  ? m(msg("No notes were published for this release."))
                  : undefined,
              ]}
            />
            <ActionRow
              icon="arrow.up.right"
              title={
                omitted > 0
                  ? m(
                      msg`${plural(
                        { count: omitted },
                        {
                          one: part`${{ count: omitted }} more change on GitHub`,
                          other: part`${{ count: omitted }} more changes on GitHub`,
                        },
                      )}`,
                    )
                  : m(msg("View release on GitHub"))
              }
              onPress={() => openWebUrl(release.url)}
            />
          </View>
        );
      })}
      {historyUrl === null ? null : (
        <ActionRow
          icon="arrow.up.right"
          title={
            notes.omittedReleaseCount > 0
              ? m(
                  msg`${plural(
                    { count: notes.omittedReleaseCount },
                    {
                      one: part`${{ count: notes.omittedReleaseCount }} older release on the vendor's site`,
                      other: part`${{ count: notes.omittedReleaseCount }} older releases on the vendor's site`,
                    },
                  )}`,
                )
              : m(msg("All releases on the vendor's site"))
          }
          onPress={() => openWebUrl(historyUrl)}
        />
      )}
    </View>
  );
}

/** Fetches only once opened, from the server that owns the CLI. */
export function ProviderReleaseNotesRows(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const name = props.provider.displayName ?? props.provider.driver;
  return (
    <View>
      <ActionRow
        icon="doc.text"
        title={open ? m(msg("Hide release notes")) : m(msg`What's new in ${{ provider: name }}`)}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <ReleaseNotesContent environmentId={props.environmentId} provider={props.provider} />
      ) : null}
    </View>
  );
}
