import { useAtomValue } from "@effect/atom-react";
import type {
  HubSnapshot,
  HubTask,
  HubTaskAction,
  HubTaskBucket,
  HubTaskDraft,
  ModelSelection,
  ProviderInstanceId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  ListPlusIcon,
  MessageSquareIcon,
  PencilIcon,
  PlayIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { hubEnvironment } from "../../state/hubs";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import {
  groupHubTasks,
  hubTaskActions,
  hubTaskGroupLabel,
  hubTaskStateLabel,
  hubTaskStateVariant,
  hubTaskGroupBucket,
  hubTaskGroupNextCursor,
  unseenHubTasks,
} from "@t3tools/client-runtime/hub-presentation";
import { newHubTaskKey } from "./HubPanel.logic";

type Editor = { readonly mode: "add" } | { readonly mode: "edit"; readonly task: HubTask } | null;

export function HubTasks({
  threadRef,
  snapshot,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly snapshot: HubSnapshot;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canChange = useAtomValue(hubEnvironment.task.permissionAtom(threadRef.environmentId));
  const changeTask = useAtomCommand(hubEnvironment.task, { label: "hub task" });
  const [editor, setEditor] = useState<Editor>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const groups = groupHubTasks(snapshot.tasks);
  const shownKeys = new Set(snapshot.tasks.map((task) => task.key));

  const run = async (key: string, change: HubTaskAction) => {
    setPendingKey(key);
    const result = await changeTask({
      environmentId: threadRef.environmentId,
      input: { coordinatorThreadId: threadRef.threadId, change },
    });
    setPendingKey(null);
    return result._tag === "Success";
  };

  const openWorker = (task: HubTask) =>
    useRightPanelStore.getState().openThread(threadRef, task.workerThreadId);
  const rowProps: HubTaskRowActions = {
    canChange,
    run: (key, change) => void run(key, change),
    openWorker,
    edit: (task) => setEditor({ mode: "edit", task }),
  };

  return (
    <div className="grid gap-4 p-3">
      {editor ? (
        <HubTaskForm
          key={editor.mode === "edit" ? editor.task.key : "add"}
          threadRef={threadRef}
          editing={editor.mode === "edit" ? editor.task : null}
          onCancel={() => setEditor(null)}
          onSubmit={async (task, enqueue) => {
            const saved = await run(
              task.key,
              editor.mode === "edit" ? { action: "edit", task } : { action: "add", task, enqueue },
            );
            if (saved) setEditor(null);
            return saved;
          }}
        />
      ) : canChange ? (
        <Button
          size="sm"
          variant="outline"
          className="justify-self-start"
          onClick={() => setEditor({ mode: "add" })}
        >
          <ListPlusIcon />
          <T>Add task</T>
        </Button>
      ) : null}

      {groups.length === 0 && !editor ? (
        <p className="text-sm text-muted-foreground">
          <T>
            No tasks yet. Add one here, or ask this chat to plan the work: agents can add and update
            the Hub's tasks too.
          </T>
        </p>
      ) : null}

      {groups.map((group) => {
        const nextCursor = hubTaskGroupNextCursor(snapshot, group.id);
        return (
          <section key={group.id} className="grid gap-1.5">
            <h3 className="text-xs font-medium text-muted-foreground">
              {hubTaskGroupLabel(group.id, messages)}
              <span className="ms-1.5 tabular-nums">
                {nextCursor ? gt`${{ count: group.tasks.length }}+` : group.tasks.length}
              </span>
            </h3>
            <ul className="divide-y divide-border/50 rounded-lg border border-border/60">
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
                  threadRef={threadRef}
                  bucket={hubTaskGroupBucket(group.id)}
                  cursor={nextCursor}
                  seen={shownKeys}
                  rowProps={rowProps}
                  pendingKey={pendingKey}
                />
              ) : null}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

interface HubTaskRowActions {
  readonly canChange: boolean;
  readonly run: (key: string, change: HubTaskAction) => void;
  readonly openWorker: (task: HubTask) => void;
  readonly edit: (task: HubTask) => void;
}

function HubTaskRow({
  task,
  pending,
  canChange,
  run,
  openWorker,
  edit,
}: HubTaskRowActions & { readonly task: HubTask; readonly pending: boolean }) {
  const gt = useGT();
  const messages = useMessages();
  const actions = hubTaskActions(task);
  return (
    <li key={task.key} className="grid gap-1 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{task.title}</span>
        <Badge size="sm" variant={hubTaskStateVariant(task.state)}>
          {hubTaskStateLabel(task.state, messages)}
        </Badge>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span className="truncate font-mono">{task.modelSelection.model}</span>
        <span>·</span>
        <span>{formatRelativeTimeLabel(task.updatedAt, undefined, messages)}</span>
        {task.recoveryAttempts > 0 ? (
          <>
            <span>·</span>
            <span>
              {gt`${plural({ count: task.recoveryAttempts }, { one: part`Retried ${{ count: task.recoveryAttempts }} time`, other: part`Retried ${{ count: task.recoveryAttempts }} times` })}`}
            </span>
          </>
        ) : null}
      </div>
      {task.statusDetail ? (
        <p
          className={
            task.state === "waiting_on_user" || task.state === "failed"
              ? "text-xs text-warning-foreground"
              : "text-xs text-muted-foreground"
          }
        >
          {task.statusDetail}
        </p>
      ) : null}
      {canChange || actions.openWorker ? (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {canChange && actions.queue ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void run(task.key, { action: "queue", key: task.key })}
            >
              {pending ? <Spinner className="size-3" /> : <PlayIcon />}
              {gt({ context: "send a hub to-do to its model" })`Queue`}
            </Button>
          ) : null}
          {canChange && actions.retry ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void run(task.key, { action: "retry", key: task.key })}
            >
              {pending ? <Spinner className="size-3" /> : <RotateCcwIcon />}
              <T>Try again</T>
            </Button>
          ) : null}
          {canChange && actions.stop ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void run(task.key, { action: "stop", key: task.key })}
            >
              <XIcon />
              {gt({ context: "stop a stalled hub task" })`Stop`}
            </Button>
          ) : null}
          {actions.openWorker ? (
            <Button size="xs" variant="outline" onClick={() => openWorker(task)}>
              <MessageSquareIcon />
              <T>Open worker chat</T>
            </Button>
          ) : null}
          {canChange && actions.edit ? (
            <Button size="xs" variant="ghost" disabled={pending} onClick={() => edit(task)}>
              <PencilIcon />
              {gt({ context: "edit a hub task" })`Edit`}
            </Button>
          ) : null}
          {canChange && actions.cancel ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              onClick={() => void run(task.key, { action: "cancel", key: task.key })}
            >
              <XIcon />
              {gt({ context: "cancel a hub task" })`Cancel`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** One older page of a group, read on request, with the page after it behind its own button. */
function HubOlderTasks({
  threadRef,
  bucket,
  cursor,
  seen,
  rowProps,
  pendingKey,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bucket: HubTaskBucket;
  readonly cursor: string;
  readonly seen: ReadonlySet<string>;
  readonly rowProps: HubTaskRowActions;
  readonly pendingKey: string | null;
}) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <li className="px-3 py-1.5">
        <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
          <T>Show more</T>
        </Button>
      </li>
    );
  }
  return (
    <HubTaskPage
      threadRef={threadRef}
      bucket={bucket}
      cursor={cursor}
      seen={seen}
      rowProps={rowProps}
      pendingKey={pendingKey}
    />
  );
}

function HubTaskPage({
  threadRef,
  bucket,
  cursor,
  seen,
  rowProps,
  pendingKey,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bucket: HubTaskBucket;
  readonly cursor: string;
  readonly seen: ReadonlySet<string>;
  readonly rowProps: HubTaskRowActions;
  readonly pendingKey: string | null;
}) {
  const messages = useMessages();
  const query = useEnvironmentQuery(
    hubEnvironment.tasksPage({
      environmentId: threadRef.environmentId,
      input: { coordinatorThreadId: threadRef.threadId, bucket, cursor },
    }),
    messages,
  );
  if (query.data === null) {
    return (
      <li className="px-3 py-2 text-xs text-muted-foreground">
        {query.error ?? <Spinner className="size-3" />}
      </li>
    );
  }
  const tasks = unseenHubTasks(query.data.tasks, seen);
  const nextSeen = new Set([...seen, ...tasks.map((task) => task.key)]);
  return (
    <>
      {tasks.map((task) => (
        <HubTaskRow key={task.key} {...rowProps} task={task} pending={pendingKey === task.key} />
      ))}
      {query.data.nextCursor ? (
        <HubOlderTasks
          threadRef={threadRef}
          bucket={bucket}
          cursor={query.data.nextCursor}
          seen={nextSeen}
          rowProps={rowProps}
          pendingKey={pendingKey}
        />
      ) : null}
    </>
  );
}

function HubTaskForm({
  threadRef,
  editing,
  onCancel,
  onSubmit,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly editing: HubTask | null;
  readonly onCancel: () => void;
  readonly onSubmit: (task: HubTaskDraft, enqueue: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
  const environmentId = threadRef.environmentId;
  const shell = useQuietThreadShell(threadRef);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, shell?.projectId ?? null);
  // The key is fixed for this submission, so a retry after a timeout cannot add the task twice.
  const [key] = useState(() => editing?.key ?? newHubTaskKey());
  const [title, setTitle] = useState(editing?.title ?? "");
  const [prompt, setPrompt] = useState(editing?.prompt ?? "");
  const [chosen, setChosen] = useState<ModelSelection | null>(editing?.modelSelection ?? null);
  const [saving, setSaving] = useState(false);
  const selection = chosen ?? shell?.modelSelection ?? null;
  const activeInstanceId =
    selection?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const activeModel = selection?.model ?? "";
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    activeInstanceId,
    activeModel,
  );
  const ready = title.trim().length > 0 && prompt.trim().length > 0 && selection !== null;

  const submit = async (enqueue: boolean) => {
    if (!ready || saving || selection === null) return;
    setSaving(true);
    await onSubmit(
      { key, title: title.trim(), prompt: prompt.trim(), modelSelection: selection },
      enqueue,
    );
    setSaving(false);
  };

  return (
    <form
      className="grid gap-3 rounded-lg border border-border/60 bg-card/40 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(editing === null);
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`hub-task-title-${key}`}>
          <T>Title</T>
        </Label>
        <Input
          id={`hub-task-title-${key}`}
          autoFocus
          maxLength={160}
          disabled={saving}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`hub-task-prompt-${key}`}>
          <T>Prompt</T>
        </Label>
        <Textarea
          id={`hub-task-prompt-${key}`}
          className="max-h-64 min-h-20 overflow-y-auto"
          placeholder={gt`What should the worker do?`}
          maxLength={16_384}
          disabled={saving}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label>
          <T>Model</T>
        </Label>
        <div>
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={saving}
            activeInstanceId={activeInstanceId}
            model={activeModel}
            lockedProvider={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={modelOptionsByInstance}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onInstanceModelChange={(instanceId, model) =>
              setChosen(createModelSelection(instanceId, model))
            }
          />
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
          {gt({ context: "close the hub task form" })`Cancel`}
        </Button>
        {editing === null ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!ready || saving}
            onClick={() => void submit(false)}
          >
            <T>Save as to-do</T>
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={!ready || saving}>
          {saving ? <Spinner className="size-3" /> : null}
          {editing === null ? gt`Add to queue` : gt`Save`}
        </Button>
      </div>
    </form>
  );
}
