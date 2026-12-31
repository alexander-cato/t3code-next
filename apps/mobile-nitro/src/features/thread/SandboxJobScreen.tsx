import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canCancelSandboxJob,
  sandboxCleanupUnconfirmed,
  sandboxJobFacts,
  sandboxJobStatus,
  sandboxLogTail,
} from "@t3tools/client-runtime/state/sandbox-jobs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SandboxFile, SandboxJob, SandboxJobId } from "@t3tools/contracts/sandboxJobs";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { sandboxJobsEnvironment } from "../../state/sandboxJobs.ts";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const LOG_LINES = 300;
const QUIET = { reportFailure: false } as const;

/** apps/mobile's SandboxJobSheet: one CCloud job's state, log, files and preview. */
export function SandboxJobScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["SandboxJob"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const result = useAtomValue(
    sandboxJobsEnvironment.job({
      environmentId: params.environmentId,
      input: { id: params.jobId },
    }),
  );
  const job = AsyncResult.getOrElse(result, () => null);
  const error =
    result._tag === "Failure" ? errorDisplayMessage(Cause.squash(result.cause), m) : null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: job?.title ?? m(msg("CCloud job")) }} />
      <ScrollPage gap={16} paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {job === null ? (
          <Text key="loading" fontSize={14} color={theme.muted} textAlign="center">
            {error ?? m(msg("Loading job…"))}
          </Text>
        ) : (
          <SandboxJobDetails key="details" threadRef={threadRef} job={job} />
        )}
      </ScrollPage>
    </View>
  );
}

function SandboxJobDetails(props: {
  readonly threadRef: ScopedThreadRef;
  readonly job: SandboxJob;
}) {
  const { job, threadRef } = props;
  const { environmentId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const { monoFont } = useAppearanceTypography();
  const mono = monoFont === undefined ? {} : { font: monoFont };
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const canOperate = useAtomValue(sandboxJobsEnvironment.cancel.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);

  /** Runs one action at a time and says why it failed. */
  const act = async <A, E>(title: string, run: () => Promise<AtomCommandResult<A, E>>) => {
    if (busy) return null;
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      void showAlert(
        title,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
      );
    }
    return null;
  };

  const target = { environmentId, input: { id: job.id } };
  const showFile = async (file: SandboxFile) => {
    const opened = await act(m(msg("Could not open the file")), () =>
      runAtomCommand(
        appAtomRegistry,
        sandboxJobsEnvironment.openFile,
        { environmentId, input: { id: job.id, path: file.path } },
        QUIET,
      ),
    );
    if (opened !== null) navigation.replace("ThreadFile", { ...threadRef, path: opened.path });
  };
  const showPreview = async () => {
    const opened = await act(m(msg("Unable to open preview")), () =>
      runAtomCommand(appAtomRegistry, sandboxJobsEnvironment.openPreview, target, QUIET),
    );
    if (opened !== null) {
      navigation.replace("ThreadLocalPreview", { environmentId, url: opened.url });
    }
  };

  return (
    <View layout={{ gap: 16 }}>
      <View layout={{ gap: 4 }}>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {m(sandboxJobStatus(job).label)}
        </Text>
        {job.reason === null ? null : (
          <Text fontSize={14} color={theme.muted}>
            {job.reason}
          </Text>
        )}
      </View>
      {canOperate && job.preview?.state === "open" ? (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Button
            label={m(msg("Open preview"))}
            tone="primary"
            disabled={busy}
            onPress={() => void showPreview()}
          />
          <Button
            label={m(msg("Close preview"))}
            disabled={busy}
            onPress={() =>
              void act(m(msg("Could not close the preview")), () =>
                runAtomCommand(appAtomRegistry, sandboxJobsEnvironment.closePreview, target, QUIET),
              )
            }
          />
        </View>
      ) : null}
      {canOperate && canCancelSandboxJob(job) ? (
        <Button
          label={m(msg("Cancel job"))}
          tone="danger"
          disabled={busy}
          onPress={() =>
            void act(m(msg("Could not cancel the job")), () =>
              runAtomCommand(appAtomRegistry, sandboxJobsEnvironment.cancel, target, QUIET),
            )
          }
        />
      ) : null}
      <View
        layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}
        style={{ background: theme.subtle, cornerRadius: 12 }}
      >
        <Text fontSize={12} lineHeight={17} color={theme.foreground} numberOfLines={0} {...mono}>
          {job.command}
        </Text>
      </View>
      {job.startedAt === null ? null : (
        <SandboxJobLog environmentId={environmentId} jobId={job.id} />
      )}
      {job.files.length > 0 ? (
        <View>
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {m(msg("Returned files"))}
          </Text>
          {job.files.map((file) => (
            <Pressable
              key={file.id}
              accessibilityTitle={m(msg`Open ${{ path: file.path }}`)}
              disabled={busy}
              onPress={() => void showFile(file)}
              layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <Icon name="doc" size={14} color={theme.muted} />
              <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
                {file.path}
              </Text>
              <Text fontSize={12} color={theme.muted}>
                {formatBytes(file.bytes)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View layout={{ gap: 8 }}>
        {sandboxJobFacts(job, m).map(({ id, label, value }) => (
          <View key={id}>
            <Text fontSize={12} color={theme.muted}>
              {label}
            </Text>
            <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
              {value}
            </Text>
          </View>
        ))}
      </View>
      {sandboxCleanupUnconfirmed(job) ? (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("CCloud could not confirm that this job's container is gone."))}
        </Text>
      ) : null}
    </View>
  );
}

/** It alone subscribes, so each page of the log re-renders only this. */
function SandboxJobLog(props: {
  readonly environmentId: EnvironmentId;
  readonly jobId: SandboxJobId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { monoFont } = useAppearanceTypography();
  const result = useAtomValue(
    sandboxJobsEnvironment.log({
      environmentId: props.environmentId,
      input: { id: props.jobId },
    }),
  );
  const view = AsyncResult.getOrElse(result, () => null);
  const tail = view === null ? null : sandboxLogTail(view, LOG_LINES);
  if (view === null || tail === null || tail.text === "") {
    const error =
      result._tag === "Failure" ? errorDisplayMessage(Cause.squash(result.cause), m) : null;
    return (
      <Text fontSize={12} color={theme.muted}>
        {error
          ? m(msg`Couldn't load the log: ${{ error }}`)
          : view === null
            ? m(msg("Loading log…"))
            : view.ended
              ? m(msg("No output."))
              : m(msg("No output yet."))}
      </Text>
    );
  }
  return (
    <View
      layout={{
        gap: 4,
        borderWidth: 1,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 8,
        paddingBottom: 8,
      }}
      style={{ borderColor: theme.border, cornerRadius: 12 }}
    >
      {tail.clipped ? (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("Earlier output not shown"))}
        </Text>
      ) : null}
      <Text
        fontSize={11}
        lineHeight={16}
        color={theme.foreground}
        numberOfLines={0}
        {...(monoFont === undefined ? {} : { font: monoFont })}
      >
        {tail.text}
      </Text>
    </View>
  );
}
