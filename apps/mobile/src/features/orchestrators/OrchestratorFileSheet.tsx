import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATOR_PREFERENCES_MAX_CHARS,
  type OrchestratorContextFile,
} from "@t3tools/contracts/orchestrators";
import { part, plural, useGT, useLocale } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { orchestratorEnvironment } from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { FilePreviewLoading } from "../files/FilePreviewFeedback";
import { SourceFileSurface } from "../files/SourceFileSurface";

export const unsentLabel = (
  gt: ReturnType<typeof useGT>,
  file: Pick<OrchestratorContextFile, "unsent" | "unsentLines"> | undefined,
) =>
  file?.unsent === "tooLarge"
    ? gt`Agents get none of this file: it is too large`
    : file?.unsent === "notText"
      ? gt`Agents get none of this file: it is not plain text`
      : file?.unsent === "unreadable"
        ? gt`Agents get none of this file: it could not be read`
        : file?.unsentLines
          ? gt`${plural({ count: file.unsentLines }, { one: "Agents do not get the last line", other: part`Agents do not get the last ${{ count: file.unsentLines }} lines` })}`
          : null;

/** One file of an orchestrator's shared context, read-only. */
export function OrchestratorFileSheet({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly path: string;
}>) {
  const gt = useGT();
  const locale = useLocale();
  const navigation = useNavigation();
  const { environmentId, threadId, path } = route.params;
  const context = useEnvironmentQuery(
    orchestratorEnvironment.context({ environmentId, input: { orchestratorThreadId: threadId } }),
  );
  const entry = context.data?.files.find((listed) => listed.path === path);
  const unsent = unsentLabel(gt, entry);
  const file = useEnvironmentQuery(
    orchestratorEnvironment.readFile({
      environmentId,
      input: { orchestratorThreadId: threadId, path },
    }),
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={path.split("/").at(-1) ?? path} onClose={() => navigation.goBack()} />
      <ScreenContent>
        {unsent ? (
          <View accessibilityRole="alert" className="gap-0.5 px-4 pb-2">
            <Text className="font-t3-medium text-xs text-warning-foreground">{unsent}</Text>
            {entry?.unsentLines ? (
              <Text className="text-xs text-foreground-muted">
                {gt`This file is over ${{ limit: ORCHESTRATOR_PREFERENCES_MAX_CHARS.toLocaleString(locale) }} characters, and agents get only the whole lines that fit. Shorten it so every preference applies.`}
              </Text>
            ) : null}
          </View>
        ) : null}
        {file.data === null ? (
          file.error === null ? (
            <FilePreviewLoading message={gt`Loading file...`} />
          ) : (
            <View className="flex-1 items-center justify-center px-6">
              <EmptyState
                title={gt`File unavailable`}
                detail={file.error}
                actionLabel={gt`Try again`}
                onAction={file.refresh}
              />
            </View>
          )
        ) : /\.(md|markdown|mdx)$/i.test(path) ? (
          <FileMarkdownPreview
            cwd=""
            relativePath={path}
            environmentId={environmentId}
            threadId={null}
            markdown={file.data.text}
            captured
          />
        ) : (
          <SourceFileSurface contents={file.data.text} path={path} selectable />
        )}
      </ScreenContent>
    </View>
  );
}
