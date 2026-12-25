import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { LegendList } from "@legendapp/list/react-native";
import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
} from "@t3tools/contracts/orchestrators";
import { type PullRequestListState } from "@t3tools/contracts/pullRequest";
import { type ScopedProjectRef, type ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SearchField } from "../../components/ui/SearchField";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { uuidv4 } from "../../lib/uuid";
import { useDebouncedValue } from "../../state/queries";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import {
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { activeComposerDraftKey } from "../../state/use-thread-composer-state";
import { useThreadSelection } from "../../state/use-thread-selection";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { PullRequestListRow } from "./PullRequestListRow";
import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  pullRequestListInput,
  scopedPullRequestListKey,
  type EnvironmentPullRequestListEntry,
} from "./pullRequestList";
import { usePullRequestList } from "./usePullRequestList";

export function ProjectPullRequestsSheet(
  props: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>,
) {
  const navigation = useNavigation();
  const gt = useGT();
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const connected = usePullRequestConnected(environmentId);
  const project =
    selectedThread?.environmentId === environmentId &&
    selectedThread.id === props.route.params.threadId &&
    isOrchestratorThreadId(selectedThread.id) &&
    !isGlobalOrchestratorThreadId(selectedThread.id) &&
    selectedThreadProject?.environmentId === environmentId &&
    selectedThreadProject.id === selectedThread.projectId
      ? selectedThreadProject
      : null;
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Project pull requests`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        {!connected ? (
          <ListMessage text={gt`Connect to this project's environment to browse pull requests.`} />
        ) : canRead && project && selectedThread ? (
          <ProjectPullRequestList
            projectRef={{ environmentId, projectId: project.id }}
            threadRef={{ environmentId, threadId: selectedThread.id }}
          />
        ) : (
          <ListMessage text={gt`Pull requests unavailable`} />
        )}
      </ScreenContent>
    </View>
  );
}

function ListMessage({ text }: { text: string }) {
  return <Text className="px-4 py-4 text-center text-sm text-foreground-muted">{text}</Text>;
}

function ProjectPullRequestList({
  projectRef,
  threadRef,
}: {
  projectRef: ScopedProjectRef;
  threadRef: ScopedThreadRef;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environmentId, projectId } = projectRef;
  const canCite = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [state, setState] = useState<PullRequestListState>("open");
  const [search, setSearch] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const searchRef = useRef<TextInputInstance>(null);
  const query = useDebouncedValue(search.trim().slice(0, 200), 180);
  const controls = {
    ...DEFAULT_PR_LIST_CONTROLS,
    state,
    projectId,
    projectEnvironmentId: environmentId,
  };
  const list = usePullRequestList([
    { environmentId, input: pullRequestListInput(controls, query) },
  ]);
  const unconfigured = list.answeredHeads.some(({ head }) => head.providers.length === 0);
  const listError = list.error ?? list.data.errors.map((error) => error.message).join("\n");
  const entries = filterPullRequestList(
    list.entries,
    controls,
    list.data.viewers,
    query,
    list.data.localSearchHosts,
  );
  const states = [
    { value: "open", label: gt`Open` },
    { value: "closed", label: gt`Closed` },
    { value: "merged", label: gt`Merged` },
    { value: "all", label: gt`All` },
  ] as const;
  const open = (item: EnvironmentPullRequestListEntry) => {
    Keyboard.dismiss();
    navigation.dispatch(
      StackActions.push("PullRequest", {
        environmentId,
        projectId,
        repository: item.repository,
        number: item.number,
        host: item.host,
        initialSummary: item,
      }),
    );
  };
  const cite = async (item: EnvironmentPullRequestListEntry) => {
    const draftKey = activeComposerDraftKey({ environmentId, id: threadRef.threadId });
    await waitForComposerDraftsLoaded();
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const draft = getComposerDraftSnapshot(draftKey);
    const { number, title, url, headBranch, baseBranch, state, isDraft } = item;
    const context = pullRequestComposerContext(
      { number, title, url, headBranch, baseBranch, state, isDraft },
      uuidv4(),
    );
    if (
      !draft.context?.records.some(
        (record) =>
          record.kind === "review-comment" &&
          "pullRequest" in record &&
          record.pullRequest?.url === item.url &&
          record.filePath === context.filePath,
      ) &&
      !insertComposerDraftContext(
        draftKey,
        {
          text: formatComposerContextReference(context),
          context: { version: 1, records: [context] },
        },
        { text: draft.text, start: draft.text.length, end: draft.text.length },
      )
    ) {
      Dialog.alert(
        gt`Too many context items`,
        gt`Remove some context from the draft and try again.`,
      );
      return;
    }
    setFeedback(gt`Added to chat: ${{ pullRequest: `${item.repository} #${item.number}` }}`);
  };

  return (
    <View className="flex-1 bg-screen">
      <View className="gap-2 px-3 pt-2">
        <View className="flex-row">
          <SearchField
            inputRef={searchRef}
            autoFocus={false}
            accessibilityLabel={gt`Search pull requests`}
            placeholder={gt`Search pull requests`}
            clearAccessibilityLabel={gt`Clear search`}
            value={search}
            onChangeText={setSearch}
          />
        </View>
        <SegmentedControl options={states} selected={state} onSelect={setState} />
        {feedback && (
          <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
            {feedback}
          </Text>
        )}
      </View>
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content sits outside workspace columns. */}
      <LegendList
        data={entries}
        keyExtractor={scopedPullRequestListKey}
        estimatedItemSize={80}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 12 }}
        renderItem={({ item }) => (
          <View className="flex-row items-center pe-3">
            <View className="min-w-0 flex-1">
              <PullRequestListRow
                item={item}
                selected={false}
                sidebar={false}
                busy={false}
                onSelect={open}
              />
            </View>
            {canCite ? (
              <Button
                size="compact"
                label={gt`Add to chat`}
                accessibilityLabel={gt`Add ${{ pullRequest: `${item.repository} #${item.number}` }} to chat`}
                onPress={() => void cite(item)}
              />
            ) : null}
          </View>
        )}
        ListEmptyComponent={
          list.isPending ? (
            <AppActivityIndicator />
          ) : (
            <ListMessage
              text={
                listError ||
                (unconfigured
                  ? gt`This project has no repository configured for pull requests.`
                  : gt`No pull requests`)
              }
            />
          )
        }
        ListFooterComponent={
          list.hasMore || list.loadMoreError || listError ? (
            <View className="items-center gap-1 py-3">
              {list.loadMoreError ? <ListMessage text={list.loadMoreError} /> : null}
              {listError && entries.length > 0 ? <ListMessage text={listError} /> : null}
              {listError ? (
                <Button
                  size="compact"
                  label={gt`Retry`}
                  loading={list.refreshing}
                  onPress={list.onRefresh}
                />
              ) : null}
              {list.hasMore ? (
                <Button
                  size="compact"
                  label={gt`Load more pull requests`}
                  loading={list.loadingMore}
                  onPress={() => list.loadMore(list.loadMoreError !== null)}
                />
              ) : null}
            </View>
          ) : null
        }
      />
    </View>
  );
}
