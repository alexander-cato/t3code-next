import type { StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderReleaseNote,
  ServerProviderReleaseNotes,
} from "@t3tools/contracts/server";
import { part, plural, T, useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const RELEASE_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function formatVersion(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

function statusText(
  status: ServerProviderReleaseNotes["status"],
  gt: ReturnType<typeof useGT>,
): string | null {
  switch (status) {
    case "complete":
      return null;
    case "partial":
      return gt`Some release notes for this update are unavailable.`;
    case "unsupported":
      return gt`This provider does not publish release notes CCode can show here.`;
    case "rate-limited":
      return gt`GitHub is limiting requests from this machine. Try again in a few minutes.`;
    case "unavailable":
      return gt`Release notes could not be reached. Check the connection and try again.`;
  }
}

function ReleaseSection({ release }: { readonly release: ServerProviderReleaseNote }) {
  const gt = useGT();
  const omitted = Math.max(0, release.totalItems - release.items.length);
  const title = release.releasedAt
    ? `${formatVersion(release.version)} · ${RELEASE_DATE.format(new Date(release.releasedAt))}`
    : formatVersion(release.version);
  return (
    <SettingsSection title={title}>
      <View className="gap-2 p-4">
        {release.items.length === 0 && release.totalItems === 0 ? (
          <Text className="text-sm text-foreground-muted">
            <T>No notes were published for this release.</T>
          </Text>
        ) : null}
        {release.items.map((item, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- release notes can repeat a line
          <View key={`${index}:${item}`} className="flex-row gap-2">
            <Text className="text-sm text-foreground-muted">•</Text>
            <Text selectable className="min-w-0 flex-1 text-sm text-foreground">
              {item.split("`").map((part, partIndex) =>
                partIndex % 2 === 1 ? (
                  // oxlint-disable-next-line react/no-array-index-key -- split parts have no identity
                  <Text key={partIndex} className="font-mono text-sm text-foreground">
                    {part}
                  </Text>
                ) : (
                  part
                ),
              )}
            </Text>
          </View>
        ))}
      </View>
      <ListActionRow
        icon="arrow.up.right"
        label={
          omitted === 0
            ? gt`View release on GitHub`
            : gt`${plural(
                { count: omitted },
                {
                  one: part`${{ count: omitted }} more change on GitHub`,
                  other: part`${{ count: omitted }} more changes on GitHub`,
                },
              )}`
        }
        onPress={() => void tryOpenWebLink(release.url)}
      />
    </SettingsSection>
  );
}

export function SettingsProviderReleaseNotesRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providerName: string;
}>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environmentId, instanceId, providerName } = route.params;
  const query = useEnvironmentQuery(
    serverEnvironment.providerReleaseNotes({ environmentId, input: { instanceId } }),
  );
  const notes = query.data;
  const status = notes ? statusText(notes.status, gt) : null;
  const canRetry =
    query.error !== null || notes?.status === "unavailable" || notes?.status === "rate-limited";

  return (
    <SettingsScreen title={gt`What's new in ${{ provider: providerName }}`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="gap-1 px-2">
          <Text className="text-sm text-foreground-muted">
            {notes?.installedVersion && notes.offeredVersion
              ? gt`Every release after ${{ installed: formatVersion(notes.installedVersion) }} through ${{ offered: formatVersion(notes.offeredVersion) }}.`
              : notes?.offeredVersion
                ? gt`Changes in ${{ offered: formatVersion(notes.offeredVersion) }}.`
                : notes === null && query.error === null
                  ? gt`Loading release notes…`
                  : null}
          </Text>
          {query.error !== null && notes === null ? (
            <Text className="text-sm text-foreground-muted">
              <T>Release notes could not be loaded from this machine.</T>
            </Text>
          ) : null}
          {status ? <Text className="text-sm text-foreground-muted">{status}</Text> : null}
        </View>
        {canRetry ? (
          <SettingsSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Try again`}
              loading={query.isPending}
              onPress={query.refresh}
            />
          </SettingsSection>
        ) : null}
        {notes?.releases.map((release) => (
          <ReleaseSection key={release.version} release={release} />
        ))}
        {notes?.historyUrl ? (
          <SettingsSection>
            <ListActionRow
              icon="arrow.up.right"
              label={
                notes.omittedReleaseCount > 0
                  ? gt`${plural(
                      { count: notes.omittedReleaseCount },
                      {
                        one: part`${{ count: notes.omittedReleaseCount }} older release on the vendor's site`,
                        other: part`${{ count: notes.omittedReleaseCount }} older releases on the vendor's site`,
                      },
                    )}`
                  : gt`All releases on the vendor's site`
              }
              onPress={() => void tryOpenWebLink(notes.historyUrl ?? "")}
            />
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
