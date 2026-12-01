import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  defaultHubConfig,
  groupHubTasks,
  hubBusyWorkerCount,
  hubTaskActions,
  hubTaskGroupLabel,
  hubTaskGroupBucket,
  hubTaskGroupNextCursor,
  hubTaskStateLabel,
  unseenHubTasks,
} from "@t3tools/client-runtime/hub-presentation";
import type {
  EnvironmentId,
  HubConfig,
  HubSnapshot,
  HubTask,
  HubTaskAction,
  HubTaskBucket,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { HubActionButton } from "./HubActionButton";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { hubEnvironment, useThreadHub } from "../../state/hubs";
import { environmentThreadShells } from "../../state/threads";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type HubTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/**
 * A coordinator chat's Hub on the phone: what needs you, what is running, and the to-dos.
 * Instructions, memory and library notes are edited on desktop or web.
 */
export function ThreadHubSheet({ route }: StaticScreenProps<HubTarget>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const target = route.params;
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const query = useThreadHub(target.environmentId, target.threadId);
  const canConfigure = useAtomValue(hubEnvironment.configure.permissionAtom(target.environmentId));
  const configure = useAtomCommand(hubEnvironment.configure, { label: "hub configure" });
  const [configuring, setConfiguring] = useState(false);
  const snapshot = query.data;
  const config = snapshot?.config ?? null;

  const saveConfig = async (next: HubConfig) => {
    setConfiguring(true);
    await configure({
      environmentId: target.environmentId,
      input: { coordinatorThreadId: target.threadId, config: next },
    });
    setConfiguring(false);
  };

  const openWorker = (task: HubTask) => {
    void Haptics.selectionAsync();
    // A thread replaces the leaf sheet so workspace back navigation still works.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: target.environmentId,
        threadId: task.workerThreadId,
      }),
    );
  };

  const content =
    snapshot === null ? (
      <View className="items-center pt-10">
        {query.error ? (
          <Text className="px-6 text-center text-sm text-foreground-muted">{query.error}</Text>
        ) : (
          <AppActivityIndicator />
        )}
      </View>
    ) : config === null ? (
      <View className="gap-4 px-5 pt-4">
        <Text className="text-sm text-foreground-muted">
          <T>
            A Hub hands tasks to up to 8 worker chats at once and queues the rest. Workers share
            your instructions, a memory file and a library of notes.
          </T>
        </Text>
        {canConfigure ? (
          <HubActionButton
            label={gt("Start Hub")}
            tone="primary"
            loading={configuring}
            onPress={() => void saveConfig(defaultHubConfig(thread?.title ?? ""))}
          />
        ) : (
          <Text className="text-sm text-foreground-muted">
            <T>This connection can't change this Hub.</T>
          </Text>
        )}
        <Text className="text-xs text-foreground-muted">
          <T>Set instructions and edit memory and library notes from the desktop or web app.</T>
        </Text>
      </View>
    ) : (
      <HubTaskList
        environmentId={target.environmentId}
        threadId={target.threadId}
        config={config}
        snapshot={snapshot}
        onOpenWorker={openWorker}
      />
    );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt("Hub", { $context: "right panel tab for a coordinator chat's workers" })}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {content}
          {config !== null && canConfigure ? (
            // A full row: this sheet draws its content slightly scaled, and a 44pt button lands
            // below the 44pt touch target.
            <View className="px-3 pt-4">
              <ListSection>
                <ListActionRow
                  label={
                    config.paused
                      ? gt("Resume", { $context: "resume a paused hub" })
                      : gt("Pause", { $context: "pause a hub" })
                  }
                  description={
                    config.paused
                      ? gt("Queued tasks start as workers free up.")
                      : gt("Running workers finish. No new ones start until you resume.")
                  }
                  loading={configuring}
                  onPress={() => void saveConfig({ ...config, paused: !config.paused })}
                />
              </ListSection>
            </View>
          ) : null}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

function HubTaskList(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly config: HubConfig;
  readonly snapshot: HubSnapshot;
  readonly onOpenWorker: (task: HubTask) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canChange = useAtomValue(hubEnvironment.task.permissionAtom(props.environmentId));
  const changeTask = useAtomCommand(hubEnvironment.task, { label: "hub task" });
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const tasks = props.snapshot.tasks;
  const busy = hubBusyWorkerCount(tasks);
  const waiting = tasks.filter((task) => task.state === "waiting_on_user").length;
  const groups = groupHubTasks(tasks);
  const shownKeys = new Set(tasks.map((task) => task.key));

  const run = async (key: string, change: HubTaskAction) => {
    void Haptics.selectionAsync();
    setPendingKey(key);
    await changeTask({
      environmentId: props.environmentId,
      input: { coordinatorThreadId: props.threadId, change },
    });
    setPendingKey(null);
  };
  const rowProps: HubTaskRowActions = {
    canChange,
    run: (key, change) => void run(key, change),
    onOpenWorker: props.onOpenWorker,
  };

  return (
    <View className="gap-5 px-5 pt-2">
      <View className="gap-0.5">
        <Text className="font-t3-medium text-base text-foreground">
          {props.config.paused
            ? gt("Hub paused")
            : gt("{busy} of {limit} workers busy", { busy, limit: props.config.concurrency })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {props.config.paused
            ? gt("Running workers finish. No new ones start until you resume.")
            : waiting > 0
              ? gt(
                  "{count, plural, one {{count} task is waiting on you} other {{count} tasks are waiting on you}}",
                  { count: waiting },
                )
              : gt("Queued tasks start as workers free up.")}
        </Text>
      </View>
      {groups.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>
            No tasks yet. Ask this chat to plan the work: agents can add and update the Hub's tasks.
          </T>
        </Text>
      ) : null}
      {groups.map((group) => {
        const nextCursor = hubTaskGroupNextCursor(props.snapshot, group.id);
        return (
          <View key={group.id} className="gap-1">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {nextCursor
                ? gt("{group} · {count}+", {
                    group: hubTaskGroupLabel(group.id, m),
                    count: group.tasks.length,
                  })
                : gt("{group} · {count}", {
                    group: hubTaskGroupLabel(group.id, m),
                    count: group.tasks.length,
                  })}
            </Text>
            {group.tasks.map((task) => (
              <HubTaskRow
                key={task.key}
                {...rowProps}
                task={task}
                pending={pendingKey === task.key}
              />
            ))}
            {nextCursor ? (
              <HubOlderTasks
                environmentId={props.environmentId}
                threadId={props.threadId}
                bucket={hubTaskGroupBucket(group.id)}
                cursor={nextCursor}
                seen={shownKeys}
                rowProps={rowProps}
                pendingKey={pendingKey}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

interface HubTaskRowActions {
  readonly canChange: boolean;
  readonly run: (key: string, change: HubTaskAction) => void;
  readonly onOpenWorker: (task: HubTask) => void;
}

function HubTaskRow({
  task,
  pending,
  canChange,
  run,
  onOpenWorker,
}: HubTaskRowActions & { readonly task: HubTask; readonly pending: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const actions = hubTaskActions(task);
  return (
    <View key={task.key} className="gap-1.5 border-b border-border py-3">
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground" numberOfLines={2}>
          {task.title}
        </Text>
        <Text className="text-xs text-foreground-muted">{hubTaskStateLabel(task.state, m)}</Text>
      </View>
      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
        {task.modelSelection.model}
      </Text>
      {task.statusDetail ? (
        <Text className="text-xs text-foreground-muted">{task.statusDetail}</Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2 pt-1">
        {canChange && actions.queue ? (
          <HubActionButton
            label={gt("Queue", { $context: "send a hub to-do to its model" })}
            loading={pending}
            onPress={() => void run(task.key, { action: "queue", key: task.key })}
          />
        ) : null}
        {canChange && actions.retry ? (
          <HubActionButton
            icon="arrow.clockwise"
            label={gt("Try again")}
            loading={pending}
            onPress={() => void run(task.key, { action: "retry", key: task.key })}
          />
        ) : null}
        {canChange && actions.stop ? (
          <HubActionButton
            tone="danger"
            label={gt("Stop", { $context: "stop a stalled hub task" })}
            disabled={pending}
            onPress={() => void run(task.key, { action: "stop", key: task.key })}
          />
        ) : null}
        {canChange && actions.cancel ? (
          <HubActionButton
            tone="text"
            label={gt("Cancel", { $context: "cancel a hub task" })}
            disabled={pending}
            onPress={() => void run(task.key, { action: "cancel", key: task.key })}
          />
        ) : null}
        {actions.openWorker ? (
          <HubActionButton
            tone="text"
            icon="bubble.left"
            label={gt("Open worker chat")}
            onPress={() => onOpenWorker(task)}
          />
        ) : null}
      </View>
    </View>
  );
}

type HubTaskPageProps = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly bucket: HubTaskBucket;
  readonly cursor: string;
  readonly seen: ReadonlySet<string>;
  readonly rowProps: HubTaskRowActions;
  readonly pendingKey: string | null;
};

/** One older page of a group, read on request, with the page after it behind its own button. */
function HubOlderTasks(props: HubTaskPageProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (open) return <HubTaskPage {...props} />;
  return (
    <View className="pt-2">
      <HubActionButton tone="text" label={gt("Show more")} onPress={() => setOpen(true)} />
    </View>
  );
}

function HubTaskPage(props: HubTaskPageProps) {
  const query = useEnvironmentQuery(
    hubEnvironment.tasksPage({
      environmentId: props.environmentId,
      input: { coordinatorThreadId: props.threadId, bucket: props.bucket, cursor: props.cursor },
    }),
  );
  if (query.data === null) {
    return (
      <View className="items-start py-3">
        {query.error ? (
          <Text className="text-xs text-foreground-muted">{query.error}</Text>
        ) : (
          <AppActivityIndicator />
        )}
      </View>
    );
  }
  const tasks = unseenHubTasks(query.data.tasks, props.seen);
  const seen = new Set([...props.seen, ...tasks.map((task) => task.key)]);
  return (
    <>
      {tasks.map((task) => (
        <HubTaskRow
          key={task.key}
          {...props.rowProps}
          task={task}
          pending={props.pendingKey === task.key}
        />
      ))}
      {query.data.nextCursor ? (
        <HubOlderTasks {...props} cursor={query.data.nextCursor} seen={seen} />
      ) : null}
    </>
  );
}
