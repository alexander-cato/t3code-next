import { useAtomValue } from "@effect/atom-react";
import { ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon, FilePlusIcon, FileTextIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { readLocalApi } from "../../localApi";
import { orchestratorEnvironment } from "../../state/orchestrators";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";

/** The plain files an orchestrator and its agents share. */
export function OrchestratorContext({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const messages = useMessages();
  const query = useEnvironmentQuery(
    orchestratorEnvironment.context({
      environmentId: threadRef.environmentId,
      input: { orchestratorThreadId: threadRef.threadId },
    }),
    messages,
  );
  const [openPath, setOpenPath] = useState<string | null>(null);
  if (query.data === null) {
    return (
      <div className="flex justify-center p-6">
        {query.error ? (
          <p role="alert" className="text-destructive-foreground text-sm">
            {query.error}
          </p>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }
  const { directory, files } = query.data;
  if (openPath !== null) {
    return (
      <ContextFileEditor
        key={openPath}
        threadRef={threadRef}
        path={openPath}
        updatedAt={files.find((file) => file.path === openPath)?.updatedAt ?? null}
        onBack={() => setOpenPath(null)}
      />
    );
  }
  return (
    <div className="grid gap-3 p-3">
      <div className="grid gap-1 text-muted-foreground text-xs">
        <p>
          <T>The orchestrator and its agents read and write these files.</T>
        </p>
        <span className="flex min-w-0 font-mono">
          <MiddleTruncate value={directory} />
        </span>
      </div>
      {files.length === 0 ? (
        <p className="py-3 text-center text-muted-foreground text-sm">
          <T>No files yet. Add notes, specs or decisions every agent should know.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
          {files.map((file) => (
            <li key={file.path}>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-start text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => setOpenPath(file.path)}
              >
                <FileTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="flex min-w-0 flex-1">
                  <MiddleTruncate value={file.path} />
                </span>
                <span className="shrink-0 text-muted-foreground text-xs">
                  {formatRelativeTimeLabel(file.updatedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <NewContextFile
        threadRef={threadRef}
        paths={files.map((file) => file.path)}
        onCreated={setOpenPath}
      />
    </div>
  );
}

function NewContextFile({
  threadRef: { environmentId, threadId },
  paths,
  onCreated,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly paths: ReadonlyArray<string>;
  readonly onCreated: (path: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWrite = useAtomValue(orchestratorEnvironment.writeFile.permissionAtom(environmentId));
  const write = useAtomCommand(orchestratorEnvironment.writeFile, { reportFailure: false });
  const [path, setPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canWrite) return null;
  const trimmed = path.trim();
  const taken = paths.includes(trimmed);
  const create = async () => {
    if (trimmed === "" || taken || saving) return;
    setSaving(true);
    const result = await write({
      environmentId,
      input: { orchestratorThreadId: threadId, path: trimmed, text: "", expectedVersion: null },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, messages));
      return;
    }
    onCreated(trimmed);
  };
  const problem = taken ? gt("A file with this name already exists.") : error;
  return (
    <form
      className="grid gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          aria-label={gt("New file name")}
          placeholder="notes/plan.md"
          autoComplete="off"
          spellCheck={false}
          maxLength={512}
          value={path}
          aria-invalid={problem !== null}
          onChange={(event) => {
            setPath(event.target.value);
            setError(null);
          }}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={trimmed === "" || taken || saving}
        >
          {saving ? <Spinner className="size-3" /> : <FilePlusIcon />}
          <T>New file</T>
        </Button>
      </div>
      {problem ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          {problem}
        </p>
      ) : null}
    </form>
  );
}

function ContextFileEditor({
  threadRef: { environmentId, threadId },
  path,
  updatedAt,
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  /** Null once the file is gone from the folder. */
  readonly updatedAt: string | null;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWrite = useAtomValue(orchestratorEnvironment.writeFile.permissionAtom(environmentId));
  const write = useAtomCommand(orchestratorEnvironment.writeFile, { reportFailure: false });
  const address = { orchestratorThreadId: threadId, path };
  const query = useEnvironmentQuery(
    orchestratorEnvironment.readFile({ environmentId, input: address }),
    messages,
  );
  // Keeps the version the edit started from, so an agent's newer write reads as a conflict.
  const [draft, setDraft] = useState<{ readonly text: string; readonly version: string } | null>(
    null,
  );
  // What this editor saved, until the file is read again.
  const [saved, setSaved] = useState<{
    readonly replaced: string;
    readonly text: string;
    readonly version: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const seenUpdatedAtRef = useRef(updatedAt);
  const file =
    saved !== null && query.data?.version === saved.replaced ? saved : (query.data ?? saved);
  const dirty = draft !== null && draft.text !== file?.text;
  const changedElsewhere = dirty && file !== null && draft.version !== file.version;
  const { refresh } = query;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads the open file from the server when an agent changes it on disk
  useEffect(() => {
    if (updatedAt === null || updatedAt === seenUpdatedAtRef.current) return;
    seenUpdatedAtRef.current = updatedAt;
    refresh();
  }, [refresh, updatedAt]);

  const reload = () => {
    setDraft(null);
    setSaveError(null);
    refresh();
  };
  const save = async () => {
    if (draft === null || !dirty || saving) return;
    setSaving(true);
    const result = await write({
      environmentId,
      input: { ...address, text: draft.text, expectedVersion: draft.version },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setSaveError(formatEnvironmentQueryError(result.cause, messages));
      refresh();
      return;
    }
    if (result.value.version !== null) {
      setSaved({ replaced: draft.version, text: draft.text, version: result.value.version });
    }
    setSaveError(null);
    setDraft(null);
  };
  const back = async () => {
    const api = readLocalApi();
    if (dirty && api && !(await api.dialogs.confirm(gt("Discard your unsaved edits?")))) return;
    onBack();
  };
  const remove = async () => {
    const api = readLocalApi();
    if (!api || file === null || saving) return;
    const confirmed = await api.dialogs.confirm(gt('Delete "{path}"?', { path }), {
      variant: "destructive",
    });
    if (!confirmed) return;
    setSaving(true);
    const result = await write({
      environmentId,
      input: { ...address, text: null, expectedVersion: file.version },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setSaveError(formatEnvironmentQueryError(result.cause, messages));
      return;
    }
    onBack();
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex items-center gap-1">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Back to files")}
          onClick={() => void back()}
        >
          <ChevronLeftIcon />
        </Button>
        <span className="flex min-w-0 flex-1 font-mono text-sm">
          <MiddleTruncate value={path} />
        </span>
        {canWrite ? (
          <>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Delete {path}", { path })}
              disabled={file === null || saving}
              onClick={() => void remove()}
            >
              <Trash2Icon />
            </Button>
            <Button
              size="xs"
              disabled={!dirty || changedElsewhere || saving}
              onClick={() => void save()}
            >
              {saving ? <Spinner className="size-3" /> : null}
              {gt("Save")}
            </Button>
          </>
        ) : null}
      </div>
      {changedElsewhere || saveError !== null ? (
        <div role="alert" className="flex items-center gap-2 text-destructive-foreground text-sm">
          <span className="min-w-0 flex-1">
            {changedElsewhere
              ? gt(
                  "This file changed since you started editing. Reload to see it, and lose your edits.",
                )
              : saveError}
          </span>
          <Button size="xs" variant="outline" onClick={reload}>
            {gt("Reload", { $context: "reload a file from disk" })}
          </Button>
        </div>
      ) : null}
      {file === null ? (
        query.error ? (
          <p role="alert" className="text-destructive-foreground text-sm">
            {query.error}
          </p>
        ) : (
          <Spinner />
        )
      ) : (
        <Textarea
          aria-label={path}
          className="min-h-80 flex-1"
          spellCheck={false}
          maxLength={ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS}
          readOnly={!canWrite}
          disabled={saving}
          value={draft?.text ?? file.text}
          onChange={(event) =>
            setDraft({ text: event.target.value, version: draft?.version ?? file.version })
          }
        />
      )}
    </div>
  );
}
