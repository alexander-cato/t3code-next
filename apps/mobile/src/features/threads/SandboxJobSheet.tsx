import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canCancelSandboxJob,
  sandboxCleanupUnconfirmed,
  sandboxJobFacts,
  sandboxJobStatus,
  sandboxLogTail,
} from "@t3tools/client-runtime/state/sandbox-jobs";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SandboxFile, SandboxJob, SandboxJobId } from "@t3tools/contracts/sandboxJobs";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxJobsEnvironment, useThreadSandboxJobs } from "../../state/sandboxJobs";
import { useAtomCommand } from "../../state/use-atom-command";
import { fileRoutePathSegments } from "../files/filePath";

const LOG_LINES = 300;

type SandboxJobTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly jobId: SandboxJobId;
};

/** One CCloud job: its state, log, files and preview. */
export function SandboxJobSheet({ route }: StaticScreenProps<SandboxJobTarget>) {
  const { environmentId, threadId, jobId } = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const job = useThreadSandboxJobs(scopeThreadRef(environmentId, threadId)).find(
    (candidate) => candidate.id === jobId,
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={job?.title ?? gt`CCloud job`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {job === undefined ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Loading job…</T>
            </Text>
          ) : (
            <SandboxJobDetails target={route.params} job={job} />
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

function SandboxJobDetails(props: { readonly target: SandboxJobTarget; readonly job: SandboxJob }) {
  const { job } = props;
  const { environmentId, threadId } = props.target;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const canOperate = useAtomValue(sandboxJobsEnvironment.cancel.permissionAtom(environmentId));
  const cancel = useAtomCommand(sandboxJobsEnvironment.cancel, { reportFailure: false });
  const openFile = useAtomCommand(sandboxJobsEnvironment.openFile, { reportFailure: false });
  const openPreview = useAtomCommand(sandboxJobsEnvironment.openPreview, { reportFailure: false });
  const closePreview = useAtomCommand(sandboxJobsEnvironment.closePreview, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);

  /** Runs one action at a time and says why it failed. */
  const act = async <A, E>(title: string, run: () => Promise<AtomCommandResult<A, E>>) => {
    if (busy) return null;
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        title,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
    return null;
  };

  const input = { id: job.id };
  const showFile = async (file: SandboxFile) => {
    const opened = await act(gt`Could not open the file`, () =>
      openFile({ environmentId, input: { ...input, path: file.path } }),
    );
    if (opened === null) return;
    navigation.dispatch(
      StackActions.replace("ThreadFile", {
        environmentId,
        threadId,
        path: fileRoutePathSegments(opened.path),
      }),
    );
  };
  const showPreview = async () => {
    const opened = await act(gt`Unable to open preview`, () =>
      openPreview({ environmentId, input }),
    );
    if (opened === null) return;
    navigation.dispatch(
      StackActions.replace("ThreadLocalPreview", { environmentId, url: opened.url }),
    );
  };

  return (
    <>
      <View className="gap-1">
        <Text className="font-t3-medium text-sm text-foreground">
          {m(sandboxJobStatus(job).label)}
        </Text>
        {job.reason === null ? null : (
          <Text className="text-sm text-foreground-muted">{job.reason}</Text>
        )}
      </View>
      {canOperate && job.preview?.state === "open" ? (
        <View className="flex-row gap-2">
          <Button
            label={gt`Open preview`}
            tone="primary"
            disabled={busy}
            onPress={() => void showPreview()}
          />
          <Button
            label={gt`Close preview`}
            disabled={busy}
            onPress={() =>
              void act(gt`Could not close the preview`, () =>
                closePreview({ environmentId, input }),
              )
            }
          />
        </View>
      ) : null}
      {canOperate && canCancelSandboxJob(job) ? (
        <Button
          label={gt`Cancel job`}
          tone="danger"
          disabled={busy}
          onPress={() =>
            void act(gt`Could not cancel the job`, () => cancel({ environmentId, input }))
          }
        />
      ) : null}
      <Text selectable className="rounded-xl bg-subtle px-3 py-2 font-mono text-xs text-foreground">
        {job.command}
      </Text>
      {job.startedAt === null ? null : (
        <SandboxJobLog environmentId={environmentId} jobId={job.id} />
      )}
      {job.files.length > 0 ? (
        <View>
          <Text accessibilityRole="header" className="py-1.5 font-t3-bold text-sm">
            <T>Returned files</T>
          </Text>
          {job.files.map((file) => (
            <Pressable
              key={file.id}
              accessibilityRole="button"
              accessibilityLabel={gt`Open ${{ path: file.path }}`}
              disabled={busy}
              className="min-h-11 flex-row items-center gap-2 active:opacity-70"
              onPress={() => void showFile(file)}
            >
              <SymbolView name="doc" size={14} tintColorClassName="accent-foreground-muted" />
              <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
                {file.path}
              </Text>
              <Text className="text-xs text-foreground-muted">{formatBytes(file.bytes)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View className="gap-2">
        {sandboxJobFacts(job, m).map(({ id, label, value }) => (
          <View key={id}>
            <Text className="text-xs text-foreground-muted">{label}</Text>
            <Text selectable className="text-sm text-foreground">
              {value}
            </Text>
          </View>
        ))}
      </View>
      {sandboxCleanupUnconfirmed(job) ? (
        <Text className="text-xs text-foreground-muted">
          <T>CCloud could not confirm that this job's container is gone.</T>
        </Text>
      ) : null}
    </>
  );
}

function SandboxJobLog(props: {
  readonly environmentId: EnvironmentId;
  readonly jobId: SandboxJobId;
}) {
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    sandboxJobsEnvironment.log({
      environmentId: props.environmentId,
      input: { id: props.jobId },
    }),
  );
  const tail = data === null ? null : sandboxLogTail(data, LOG_LINES);
  if (tail === null || tail.text === "") {
    return (
      <Text className="text-xs text-foreground-muted">
        {error
          ? gt`Couldn't load the log: ${{ error }}`
          : data === null
            ? gt`Loading log…`
            : data.ended
              ? gt`No output.`
              : gt`No output yet.`}
      </Text>
    );
  }
  return (
    <View className="rounded-xl border border-border px-3 py-2">
      {tail.clipped ? (
        <Text className="pb-1 text-xs text-foreground-muted">
          <T>Earlier output not shown</T>
        </Text>
      ) : null}
      <Text selectable className="font-mono text-2xs leading-normal text-foreground">
        {tail.text}
      </Text>
    </View>
  );
}
