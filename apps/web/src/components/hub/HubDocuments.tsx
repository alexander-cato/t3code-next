import { useAtomValue } from "@effect/atom-react";
import type { HubDocument, HubDocumentResult, ScopedThreadRef } from "@t3tools/contracts";
import { ChevronLeftIcon, FilePlusIcon, FileTextIcon, RotateCcwIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { hubEnvironment } from "../../state/hubs";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { isHubFileName } from "@t3tools/client-runtime/hub-presentation";

type Entries = HubDocumentResult["entries"];

function sameDocument(left: HubDocument, right: HubDocument): boolean {
  if (left.kind === "memory" || right.kind === "memory") return left.kind === right.kind;
  return left.name === right.name;
}

/** The Hub's MEMORY.md and versioned Library notes. */
export function HubDocuments({
  threadRef,
  kind,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly kind: "memory" | "library";
}) {
  const [open, setOpen] = useState<HubDocument | null>(null);
  if (kind === "memory") {
    return <HubDocumentEditor threadRef={threadRef} document={{ kind: "memory" }} onBack={null} />;
  }
  if (open) {
    return (
      <HubDocumentEditor
        key={open.kind === "memory" ? "memory" : `library:${open.name}`}
        threadRef={threadRef}
        document={open}
        onBack={() => setOpen(null)}
      />
    );
  }
  return <HubLibraryList threadRef={threadRef} onOpen={setOpen} />;
}

function HubLibraryList({
  threadRef,
  onOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: (document: HubDocument) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    hubEnvironment.documents({
      environmentId: threadRef.environmentId,
      input: { coordinatorThreadId: threadRef.threadId, change: { action: "list" } },
    }),
    messages,
  );
  const entries: Entries | null =
    query.data?.entries.filter((entry) => entry.document.kind === "library") ?? null;
  const [name, setName] = useState("");
  const taken = entries?.some((entry) => sameDocument(entry.document, { kind: "library", name }));
  const valid = isHubFileName(name) && !taken;

  return (
    <div className="grid gap-3 p-3">
      <p className="text-xs text-muted-foreground">
        <T>
          Notes every worker can read and update. The Library keeps a history of each saved change.
        </T>
      </p>
      {query.error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {query.error}
        </p>
      ) : entries === null ? (
        <Spinner />
      ) : entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No library notes yet.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/50 rounded-lg border border-border/60">
          {entries.map((entry) =>
            entry.document.kind === "library" ? (
              <li key={entry.path}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-2 text-start text-sm hover:bg-accent/50"
                  onClick={() => onOpen(entry.document)}
                >
                  <FileTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{entry.document.name}</span>
                </button>
              </li>
            ) : null,
          )}
        </ul>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onOpen({ kind: "library", name });
        }}
      >
        <Input
          aria-label={gt("New note name")}
          placeholder={gt("new-note-name")}
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
          value={name}
          aria-invalid={name.length > 0 && !valid}
          onChange={(event) => setName(event.target.value.toLowerCase())}
        />
        <Button type="submit" size="sm" variant="outline" disabled={!valid}>
          <FilePlusIcon />
          <T>New note</T>
        </Button>
      </form>
      {name.length > 0 && !valid ? (
        <p className="text-xs text-muted-foreground">
          {taken
            ? gt("A note with this name already exists.")
            : gt("Use lowercase letters, numbers, - and _, starting with a letter or number.")}
        </p>
      ) : null}
    </div>
  );
}

function HubDocumentEditor({
  threadRef,
  document,
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly document: HubDocument;
  readonly onBack: (() => void) | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWrite = useAtomValue(
    hubEnvironment.writeDocument.permissionAtom(threadRef.environmentId),
  );
  const write = useAtomCommand(hubEnvironment.writeDocument, { reportFailure: false });
  const address = { coordinatorThreadId: threadRef.threadId };
  const query = useEnvironmentQuery(
    hubEnvironment.documents({
      environmentId: threadRef.environmentId,
      input: { ...address, change: { action: "read", document } },
    }),
    messages,
  );
  // Null until the user edits. It keeps the version the edit started from, so a worker's newer
  // write that arrives meanwhile is reported as a conflict instead of being overwritten.
  const [draft, setDraft] = useState<{
    readonly text: string;
    readonly version: string | null;
  } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const loaded = query.data;
  const entry = loaded?.entries.find((candidate) => sameDocument(candidate.document, document));
  const savedText = loaded?.text ?? "";
  const text = draft?.text ?? savedText;
  const dirty = draft !== null && draft.text !== savedText;

  const save = async () => {
    if (!loaded || saving || draft === null) return;
    setSaving(true);
    const result = await write({
      environmentId: threadRef.environmentId,
      input: {
        ...address,
        change: { action: "write", document, text: draft.text, expectedVersion: draft.version },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setSaveError(
        gt("{error} If someone else changed it, reload to see their version.", {
          error: formatEnvironmentQueryError(result.cause, messages),
        }),
      );
      return;
    }
    setSaveError(null);
    setDraft(null);
    query.refresh();
  };

  const reload = () => {
    setDraft(null);
    setSaveError(null);
    query.refresh();
  };

  const title = document.kind === "memory" ? "MEMORY.md" : `${document.name}.md`;
  const error = saveError ?? query.error;

  return (
    <div className="grid gap-2 p-3">
      <div className="flex items-center gap-2">
        {onBack ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Back to library")}
            onClick={onBack}
          >
            <ChevronLeftIcon />
          </Button>
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm">{title}</p>
          {/* A saved Library note lives in the Hub's own history, not at a workspace path. */}
          {document.kind === "memory" && entry?.path ? (
            <p className="truncate font-mono text-xs text-muted-foreground">{entry.path}</p>
          ) : null}
        </div>
        {document.kind === "library" && entry?.version ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={saving}
            onClick={() => setShowHistory(!showHistory)}
          >
            {showHistory
              ? gt("Back to current note")
              : gt("History", { $context: "hub note version history" })}
          </Button>
        ) : null}
        {!showHistory ? (
          <Button size="xs" variant="ghost" disabled={saving} onClick={reload}>
            {dirty
              ? gt("Discard", { $context: "discard unsaved edits to a hub note" })
              : gt("Reload", { $context: "reload a hub note from disk" })}
          </Button>
        ) : null}
        {canWrite && !showHistory ? (
          <Button size="xs" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <Spinner className="size-3" /> : null}
            {gt("Save")}
          </Button>
        ) : null}
      </div>
      {document.kind === "memory" ? (
        <p className="text-xs text-muted-foreground">
          <T>
            What the Hub has learned. Workers read it before they start and add to it as they go.
          </T>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
      {showHistory ? (
        <HubDocumentHistory
          threadRef={threadRef}
          document={document}
          currentVersion={entry?.version ?? null}
          canWrite={canWrite}
          onRestored={() => {
            setShowHistory(false);
            reload();
          }}
        />
      ) : loaded === null && query.error === null ? (
        <Spinner />
      ) : (
        <Textarea
          aria-label={title}
          className="min-h-80"
          spellCheck={false}
          maxLength={16_384}
          readOnly={!canWrite}
          disabled={loaded === null || saving}
          placeholder={
            entry?.version === null
              ? gt("This file doesn't exist yet. Saving creates it.")
              : undefined
          }
          value={text}
          onChange={(event) =>
            setDraft({
              text: event.target.value,
              version: draft?.version ?? entry?.version ?? null,
            })
          }
        />
      )}
    </div>
  );
}

function HubDocumentHistory({
  threadRef,
  document,
  currentVersion,
  canWrite,
  onRestored,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly document: HubDocument;
  /** The note's version as last read, so a restore cannot overwrite a newer save. */
  readonly currentVersion: string | null;
  readonly canWrite: boolean;
  readonly onRestored: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [chosen, setChosen] = useState<string | null>(null);
  const query = useEnvironmentQuery(
    hubEnvironment.documents({
      environmentId: threadRef.environmentId,
      input: { coordinatorThreadId: threadRef.threadId, change: { action: "history", document } },
    }),
    messages,
  );
  if (query.error)
    return (
      <p role="alert" className="text-sm text-destructive-foreground">
        {query.error}
      </p>
    );
  if (!query.data) return <Spinner />;
  // Newest first; each entry is one saved change.
  const versions = query.data.entries.flatMap((entry) =>
    entry.version === null ? [] : [entry.version],
  );
  if (versions.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>No saved versions yet.</T>
      </p>
    );
  }
  const selected = chosen !== null && versions.includes(chosen) ? chosen : versions[0];
  const selectedIndex = versions.indexOf(selected ?? "");
  return (
    <div className="grid gap-2">
      <ul className="flex flex-wrap gap-1" aria-label={gt("Saved versions")}>
        {versions.map((version, index) => (
          <li key={version}>
            <Button
              size="xs"
              variant={selected === version ? "secondary" : "outline"}
              aria-pressed={selected === version}
              title={version}
              onClick={() => setChosen(version)}
            >
              {index === 0
                ? gt("Latest", { $context: "newest saved version of a hub note" })
                : gt("{count, plural, one {{count} save earlier} other {{count} saves earlier}}", {
                    count: index,
                  })}
            </Button>
          </li>
        ))}
      </ul>
      {selected ? (
        <HubDocumentVersion
          key={selected}
          threadRef={threadRef}
          document={document}
          version={selected}
          currentVersion={currentVersion}
          restorable={canWrite && selectedIndex > 0}
          onRestored={onRestored}
        />
      ) : null}
    </div>
  );
}

function HubDocumentVersion({
  threadRef,
  document,
  version,
  currentVersion,
  restorable,
  onRestored,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly document: HubDocument;
  readonly version: string;
  readonly currentVersion: string | null;
  readonly restorable: boolean;
  readonly onRestored: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const write = useAtomCommand(hubEnvironment.writeDocument, { reportFailure: false });
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = useEnvironmentQuery(
    hubEnvironment.documents({
      environmentId: threadRef.environmentId,
      input: {
        coordinatorThreadId: threadRef.threadId,
        change: { action: "read", document, version },
      },
    }),
    messages,
  );
  if (query.error)
    return (
      <p role="alert" className="text-sm text-destructive-foreground">
        {query.error}
      </p>
    );
  if (!query.data) return <Spinner />;
  const text = query.data.text ?? "";

  // Restoring saves the old text as a new version, so the history keeps what it replaced.
  const restore = async () => {
    setRestoring(true);
    const result = await write({
      environmentId: threadRef.environmentId,
      input: {
        coordinatorThreadId: threadRef.threadId,
        change: { action: "write", document, text, expectedVersion: currentVersion },
      },
    });
    setRestoring(false);
    if (result._tag === "Failure") {
      setError(
        gt("{error} If someone else changed it, reload to see their version.", {
          error: formatEnvironmentQueryError(result.cause, messages),
        }),
      );
      return;
    }
    onRestored();
  };

  return (
    <div className="grid gap-2">
      {restorable ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            <T>Restoring saves this text as the newest version. Nothing is lost.</T>
          </p>
          <Button size="xs" variant="outline" disabled={restoring} onClick={() => void restore()}>
            {restoring ? <Spinner className="size-3" /> : <RotateCcwIcon />}
            <T>Restore this version</T>
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <pre className="min-h-80 whitespace-pre-wrap break-words rounded-md border p-3 text-sm">
        {text}
      </pre>
    </div>
  );
}
