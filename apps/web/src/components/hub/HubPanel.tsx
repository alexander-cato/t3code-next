import { useAtomValue } from "@effect/atom-react";
import type { HubConfig, HubSnapshot, ScopedThreadRef } from "@t3tools/contracts";
import { NetworkIcon, PauseIcon, PlayIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { hubEnvironment } from "../../state/hubs";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { HubDocuments } from "./HubDocuments";
import { HubTasks } from "./HubTasks";
import {
  defaultHubConfig,
  hubBusyWorkerCount,
  isHubFileName,
} from "@t3tools/client-runtime/hub-presentation";

type HubView = "tasks" | "memory" | "library" | "settings";

const CONCURRENCY_CHOICES = [1, 2, 3, 4, 5, 6, 7, 8] as const;

/** A coordinator chat's Hub: its workers and to-dos, shared memory and library, and settings. */
export function HubPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const input = { coordinatorThreadId: threadRef.threadId };
  const query = useEnvironmentQuery(
    hubEnvironment.snapshot({ environmentId: threadRef.environmentId, input }),
    messages,
  );
  const shell = useQuietThreadShell(threadRef);
  const [view, setView] = useState<HubView>("tasks");

  if (query.data === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        {query.error ? (
          <p role="alert" className="max-w-sm text-center">
            {query.error}
          </p>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }

  const snapshot = query.data;
  if (snapshot.config === null) {
    return <HubSetup threadRef={threadRef} threadTitle={shell?.title ?? ""} />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <HubHeader threadRef={threadRef} snapshot={snapshot} config={snapshot.config} />
      <div className="border-b border-border/60 px-3 pb-2">
        <ToggleGroup
          aria-label={gt("Hub section")}
          className="w-full *:flex-1"
          value={[view]}
          onValueChange={(next) => {
            const value = next[0];
            if (
              value === "tasks" ||
              value === "memory" ||
              value === "library" ||
              value === "settings"
            )
              setView(value);
          }}
        >
          <Toggle value="tasks">
            <T>Tasks</T>
          </Toggle>
          <Toggle value="memory">
            <T>Memory</T>
          </Toggle>
          <Toggle value="library">
            <T>Library</T>
          </Toggle>
          <Toggle value="settings">{gt("Settings", { $context: "hub settings tab" })}</Toggle>
        </ToggleGroup>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {view === "tasks" ? (
          <HubTasks threadRef={threadRef} snapshot={snapshot} />
        ) : view === "settings" ? (
          <div className="p-3">
            <HubConfigForm threadRef={threadRef} initial={snapshot.config} mode="edit" />
          </div>
        ) : (
          <HubDocuments key={view} threadRef={threadRef} kind={view} />
        )}
      </div>
    </div>
  );
}

function HubHeader({
  threadRef,
  snapshot,
  config,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly snapshot: HubSnapshot;
  readonly config: HubConfig;
}) {
  const gt = useGT();
  const canConfigure = useAtomValue(
    hubEnvironment.configure.permissionAtom(threadRef.environmentId),
  );
  const configure = useAtomCommand(hubEnvironment.configure, { label: "hub pause" });
  const [pending, setPending] = useState(false);
  const busy = hubBusyWorkerCount(snapshot.tasks);
  const waiting = snapshot.tasks.filter((task) => task.state === "waiting_on_user").length;

  const togglePause = async () => {
    setPending(true);
    await configure({
      environmentId: threadRef.environmentId,
      input: {
        coordinatorThreadId: threadRef.threadId,
        config: { ...config, paused: !config.paused },
      },
    });
    setPending(false);
  };

  return (
    <div className="flex items-center gap-2 px-3 py-2">
      <NetworkIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">
          {config.paused
            ? gt("Hub paused")
            : gt("{busy} of {limit} workers busy", { busy, limit: config.concurrency })}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {config.paused
            ? gt("Running workers finish. No new ones start until you resume.")
            : waiting > 0
              ? gt(
                  "{count, plural, one {{count} task is waiting on you} other {{count} tasks are waiting on you}}",
                  {
                    count: waiting,
                  },
                )
              : gt("Queued tasks start as workers free up.")}
        </p>
      </div>
      {canConfigure ? (
        <Button size="xs" variant="outline" disabled={pending} onClick={() => void togglePause()}>
          {pending ? <Spinner className="size-3" /> : config.paused ? <PlayIcon /> : <PauseIcon />}
          {config.paused
            ? gt("Resume", { $context: "resume a paused hub" })
            : gt("Pause", { $context: "pause a hub" })}
        </Button>
      ) : null}
    </div>
  );
}

function HubSetup({
  threadRef,
  threadTitle,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
}) {
  const [initial] = useState(() => defaultHubConfig(threadTitle));
  return (
    <div className="flex h-full flex-col overflow-y-auto p-3">
      <Empty className="flex-none">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <NetworkIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>Run this chat as a Hub</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              A Hub hands tasks to up to 8 worker chats at once and queues the rest. Workers share
              your instructions, a memory file and a library of notes. A worker that stalls is
              nudged and retried, then waits on you.
            </T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="w-full max-w-md text-left">
          <HubConfigForm threadRef={threadRef} initial={initial} mode="create" />
        </EmptyContent>
      </Empty>
    </div>
  );
}

function HubConfigForm({
  threadRef,
  initial,
  mode,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initial: HubConfig;
  readonly mode: "create" | "edit";
}) {
  const gt = useGT();
  const canConfigure = useAtomValue(
    hubEnvironment.configure.permissionAtom(threadRef.environmentId),
  );
  const configure = useAtomCommand(hubEnvironment.configure, { label: "hub configure" });
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const nameValid = isHubFileName(draft.libraryName);
  const changed =
    draft.concurrency !== initial.concurrency ||
    draft.instructions !== initial.instructions ||
    draft.libraryName !== initial.libraryName;

  const submit = async () => {
    if (!nameValid || saving) return;
    setSaving(true);
    await configure({
      environmentId: threadRef.environmentId,
      input: { coordinatorThreadId: threadRef.threadId, config: draft },
    });
    setSaving(false);
  };

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="grid gap-1.5">
        <Label>
          <T>Workers at once</T>
        </Label>
        <ToggleGroup
          aria-label={gt("Workers at once")}
          className="w-full *:flex-1"
          disabled={!canConfigure || saving}
          value={[String(draft.concurrency)]}
          onValueChange={(next) => {
            const value = Number(next[0]);
            if (Number.isInteger(value) && value >= 1 && value <= 8)
              setDraft((current) => ({ ...current, concurrency: value }));
          }}
        >
          {CONCURRENCY_CHOICES.map((count) => (
            <Toggle key={count} value={String(count)}>
              {count}
            </Toggle>
          ))}
        </ToggleGroup>
        <p className="text-xs text-muted-foreground">
          <T>Lowering this lets running workers finish before fewer start.</T>
        </p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`hub-instructions-${threadRef.threadId}`}>
          <T>Shared instructions</T>
        </Label>
        <Textarea
          id={`hub-instructions-${threadRef.threadId}`}
          className="max-h-64 min-h-24 overflow-y-auto"
          placeholder={gt("What every worker should know: goals, conventions, what to avoid.")}
          maxLength={16_384}
          disabled={!canConfigure || saving}
          value={draft.instructions}
          onChange={(event) =>
            setDraft((current) => ({ ...current, instructions: event.target.value }))
          }
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`hub-library-${threadRef.threadId}`}>
          <T>Library folder</T>
        </Label>
        <Input
          id={`hub-library-${threadRef.threadId}`}
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
          disabled={!canConfigure || saving}
          aria-invalid={!nameValid}
          value={draft.libraryName}
          onChange={(event) =>
            setDraft((current) => ({ ...current, libraryName: event.target.value.toLowerCase() }))
          }
        />
        <p
          className={
            nameValid ? "text-xs text-muted-foreground" : "text-xs text-destructive-foreground"
          }
        >
          {nameValid
            ? gt(
                "Memory is saved to .t3-hubs/{name}/MEMORY.md in this chat's workspace. T3 Code keeps library notes and their history on this environment.",
                { name: draft.libraryName },
              )
            : gt("Use lowercase letters, numbers, - and _, starting with a letter or number.")}
        </p>
      </div>
      <div className="flex justify-end">
        <Button
          type="submit"
          size="sm"
          disabled={!canConfigure || saving || !nameValid || (mode === "edit" && !changed)}
        >
          {saving ? <Spinner className="size-3" /> : null}
          {mode === "create" ? gt("Start Hub") : gt("Save")}
        </Button>
      </div>
      {!canConfigure ? (
        <p className="text-xs text-muted-foreground">
          <T>This connection can't change this Hub.</T>
        </p>
      ) : null}
    </form>
  );
}
