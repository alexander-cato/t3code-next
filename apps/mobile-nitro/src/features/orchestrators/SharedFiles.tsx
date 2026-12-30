import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SourceView } from "../files/SourceView.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { LoadError } from "./ProjectWork.tsx";
import { Note } from "./WorkDetails.tsx";

/** The files an orchestrator shares with its agents, or one of them, read-only. */
export function SharedFilesScreen() {
  const { path, ...thread } = useRoute().params as DetailRoutes["SharedFiles"];
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  const theme = useTheme();
  const title = m(msg({ context: "files an orchestrator shares with its agents" })`Shared files`);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: path?.split("/").at(-1) ?? title }} />
      {path === undefined ? (
        <FileList
          thread={thread}
          onOpen={(next) => navigation.push("SharedFiles", { ...thread, path: next })}
        />
      ) : (
        <SharedFile thread={thread} path={path} />
      )}
    </View>
  );
}

function FileList({
  thread: { environmentId, threadId },
  onOpen,
}: {
  readonly thread: ScopedThreadRef;
  readonly onOpen: (path: string) => void;
}) {
  const m = useMessages();
  const now = useNowMinuteMs();
  const bottomPadding = useListBottomPadding(24);
  const query = orchestrators.context({
    environmentId,
    input: { orchestratorThreadId: threadId },
  });
  const result = useAtomValue(query);
  const retry = useAtomRefresh(query);
  const context = AsyncResult.getOrElse(result, () => null);
  return (
    <ScrollPage paddingTop={12} paddingHorizontal={16} paddingBottom={bottomPadding} gap={12}>
      {result._tag === "Failure" ? (
        <LoadError
          error={errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again."))}
          retry={retry}
        />
      ) : context === null ? (
        <Note text={m(msg("Loading…"))} />
      ) : context.files.length === 0 ? (
        <Note
          text={m(
            msg(
              "No files yet. The orchestrator and its agents keep shared plans, decisions and notes here.",
            ),
          )}
        />
      ) : (
        <GroupedSection footer={m(msg`Saved in ${{ directory: context.directory }}`)}>
          {context.files.map((file) => (
            <GroupedRow
              key={file.path}
              icon="doc.text"
              title={file.path}
              subtitle={formatCompactRelativeTime(file.updatedAt, m, now)}
              chevron
              onPress={() => onOpen(file.path)}
            />
          ))}
        </GroupedSection>
      )}
    </ScrollPage>
  );
}

function SharedFile({
  thread: { environmentId, threadId },
  path,
}: {
  readonly thread: ScopedThreadRef;
  readonly path: string;
}) {
  const m = useMessages();
  const bottomPadding = useListBottomPadding(24);
  const query = orchestrators.readFile({
    environmentId,
    input: { orchestratorThreadId: threadId, path },
  });
  const result = useAtomValue(query);
  const retry = useAtomRefresh(query);
  const file = AsyncResult.getOrElse(result, () => null);
  if (file !== null && !/\.(md|markdown|mdx)$/i.test(path))
    return <SourceView path={path} contents={file.text} wordWrap />;
  return (
    <ScrollPage paddingTop={12} paddingHorizontal={16} paddingBottom={bottomPadding}>
      {result._tag === "Failure" ? (
        <LoadError
          error={errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again."))}
          retry={retry}
        />
      ) : file === null ? (
        <Note text={m(msg("Loading…"))} />
      ) : (
        <Markdown text={file.text} />
      )}
    </ScrollPage>
  );
}
