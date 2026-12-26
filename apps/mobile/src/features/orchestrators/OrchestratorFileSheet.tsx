import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { orchestratorEnvironment } from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { FilePreviewLoading } from "../files/FilePreviewFeedback";
import { SourceFileSurface } from "../files/SourceFileSurface";

/** One file of an orchestrator's shared context, read-only. */
export function OrchestratorFileSheet({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly path: string;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, threadId, path } = route.params;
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
