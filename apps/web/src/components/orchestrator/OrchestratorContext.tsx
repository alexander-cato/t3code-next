import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isGlobalOrchestratorThreadId,
  ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS,
  ORCHESTRATOR_PREFERENCES_MAX_CHARS,
  type OrchestratorContextFile,
} from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import {
  BookOpenIcon,
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  EyeIcon,
  FilePlusIcon,
  FileTextIcon,
  NotebookTextIcon,
  PencilIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { readLocalApi } from "../../localApi";
import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import { orchestratorEnvironment } from "../../state/orchestrators";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  categorizeContextFiles,
  isMarkdownContextPath,
  missingStandardContextFiles,
  standardContextFileTemplate,
  type StandardContextFilePath,
} from "./orchestratorWorkspace.logic";

import { useOrchestratorPanelStore } from "./orchestratorPanelStore";

const unsentLabel = (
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

/** The plain files an orchestrator and its agents share. */
export function OrchestratorContext({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    orchestratorEnvironment.context({
      environmentId: threadRef.environmentId,
      input: { orchestratorThreadId: threadRef.threadId },
    }),
    messages,
  );
  const canWrite = useAtomValue(
    orchestratorEnvironment.writeFile.permissionAtom(threadRef.environmentId),
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const { environmentId, threadId } = threadRef;
  const key = threadKey(threadRef);
  const openPath = useOrchestratorPanelStore((state) => state.openFileByThreadKey[key]?.path);
  const listVisit = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a closing hub can stay mounted during its exit animation
  useEffect(() => {
    const ref = { environmentId, threadId };
    const unsubscribe = useRightPanelStore.subscribe((state, previous) => {
      if (
        selectActiveRightPanel(previous.byThreadKey, ref) === "hub" &&
        selectActiveRightPanel(state.byThreadKey, ref) !== "hub"
      ) {
        listVisit.current++;
      }
    });
    return () => {
      unsubscribe();
      listVisit.current++;
    };
  }, [environmentId, threadId]);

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
  if (openPath !== undefined) {
    return (
      <ContextFileEditor
        key={openPath}
        threadRef={threadRef}
        path={openPath}
        updatedAt={files.find((file) => file.path === openPath)?.updatedAt ?? null}
        unsent={unsentLabel(
          gt,
          files.find((file) => file.path === openPath),
        )}
        unsentLines={files.find((file) => file.path === openPath)?.unsentLines ?? 0}
        onBack={() => useOrchestratorPanelStore.getState().setOpenFile(threadRef, null)}
      />
    );
  }

  const categorized = categorizeContextFiles(files);
  const missingStandard = missingStandardContextFiles(files);
  const hasMultipleGroups =
    [categorized.standard, categorized.workflows, categorized.other].filter(
      (group) => group.length > 0,
    ).length > 1;
  const copyLabel = isCopied ? gt`Copied folder path` : gt`Copy folder path`;

  const openExisting = (path: string) => {
    listVisit.current++;
    useOrchestratorPanelStore.getState().setOpenFile(threadRef, {
      path,
      mode: isMarkdownContextPath(path) ? "preview" : "edit",
    });
  };
  const openAfterCreate = () => {
    const visit = listVisit.current;
    return (path: string) => {
      if (visit !== listVisit.current) return;
      listVisit.current++;
      useOrchestratorPanelStore.getState().setOpenFile(threadRef, { path, mode: "edit" });
    };
  };

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 p-3">
      <div className="grid min-w-0 grid-cols-1 gap-1.5 text-muted-foreground text-xs">
        <p>
          {isGlobalOrchestratorThreadId(threadId) ? (
            <T>Keep preferences for all projects in this environment in preferences.md.</T>
          ) : (
            <T>The orchestrator and its agents read and write these files.</T>
          )}
        </p>
        <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/50 bg-background/40 py-1 pr-1 pl-2">
          <span className="flex min-w-0 flex-1 overflow-hidden font-mono text-2xs">
            <MiddleTruncate value={directory} />
          </span>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={copyLabel}
                onClick={() => copyToClipboard(directory)}
              />
            }
            label={copyLabel}
          >
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          </SharedTooltipTrigger>
        </div>
      </div>

      {canWrite && missingStandard.length > 0 ? (
        <QuickCreateStandardFiles
          threadRef={threadRef}
          missing={missingStandard}
          openAfterCreate={openAfterCreate}
        />
      ) : null}

      {files.length === 0 ? (
        <p className="py-3 text-center text-muted-foreground text-sm">
          <T>No files yet. Add notes, specs or decisions every agent should know.</T>
        </p>
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-3">
          {categorized.standard.length > 0 ? (
            <ContextFileGroup
              heading={hasMultipleGroups ? gt`Standard` : undefined}
              files={categorized.standard}
              kind="standard"
              onOpen={openExisting}
            />
          ) : null}
          {categorized.workflows.length > 0 ? (
            <ContextFileGroup
              heading={gt`Workflows`}
              files={categorized.workflows}
              kind="workflows"
              onOpen={openExisting}
            />
          ) : null}
          {categorized.other.length > 0 ? (
            <ContextFileGroup
              heading={hasMultipleGroups ? gt`Other files` : undefined}
              files={categorized.other}
              kind="other"
              onOpen={openExisting}
            />
          ) : null}
        </div>
      )}

      <NewContextFile
        threadRef={threadRef}
        paths={files.map((file) => file.path)}
        openAfterCreate={openAfterCreate}
      />
    </div>
  );
}

function QuickCreateStandardFiles({
  threadRef: { environmentId, threadId },
  missing,
  openAfterCreate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly missing: ReadonlyArray<StandardContextFilePath>;
  readonly openAfterCreate: () => (path: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const write = useAtomCommand(orchestratorEnvironment.writeFile, { reportFailure: false });
  const [creating, setCreating] = useState<StandardContextFilePath | null>(null);
  const [error, setError] = useState<string | null>(null);

  const createStandard = async (path: StandardContextFilePath) => {
    if (creating !== null) return;
    setCreating(path);
    setError(null);
    const onCreated = openAfterCreate();
    const result = await write({
      environmentId,
      input: {
        orchestratorThreadId: threadId,
        path,
        text: standardContextFileTemplate(path),
        expectedVersion: null,
      },
    });
    setCreating(null);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, messages));
      return;
    }
    onCreated(path);
  };

  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {missing.map((path) => {
          const hint =
            path === "notes.md"
              ? gt`Create shared notes and active status`
              : gt`Create standing instructions for every agent`;
          return (
            <SharedTooltipTrigger
              key={path}
              render={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={creating !== null}
                  aria-label={gt`Create ${{ path }}`}
                  onClick={() => void createStandard(path)}
                />
              }
              label={hint}
            >
              {creating === path ? <Spinner className="size-3" /> : <PlusIcon aria-hidden />}
              <span className="font-mono">{path}</span>
            </SharedTooltipTrigger>
          );
        })}
      </div>
      {error ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ContextFileGroup({
  heading,
  files,
  kind,
  onOpen,
}: {
  readonly heading?: string | undefined;
  readonly files: ReadonlyArray<OrchestratorContextFile>;
  readonly kind: "standard" | "workflows" | "other";
  readonly onOpen: (path: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <section className="grid min-w-0 grid-cols-1 gap-1.5">
      {heading ? (
        <h3 className="px-1 font-medium text-2xs uppercase tracking-wider text-muted-foreground">
          {heading}
        </h3>
      ) : null}
      <ul className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
        {files.map((file) => {
          const subtitle =
            file.path === "notes.md"
              ? gt`Shared notes`
              : file.path === "preferences.md"
                ? gt`Agent preferences`
                : null;
          const unsent = unsentLabel(gt, file);
          const displayPath =
            kind === "workflows" && file.path.startsWith("workflows/")
              ? file.path.slice("workflows/".length)
              : file.path;
          return (
            <li key={file.path}>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-start text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => onOpen(file.path)}
              >
                {file.path === "notes.md" ? (
                  <NotebookTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : file.path === "preferences.md" ? (
                  <SlidersHorizontalIcon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                ) : kind === "workflows" ? (
                  <BookOpenIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <FileTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex min-w-0 font-mono text-xs text-foreground">
                    <MiddleTruncate value={displayPath} />
                  </span>
                  {unsent ? (
                    <span className="truncate text-warning-foreground text-xs">{unsent}</span>
                  ) : subtitle ? (
                    <span className="truncate text-muted-foreground text-xs">{subtitle}</span>
                  ) : null}
                </span>
                <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                  {formatRelativeTimeLabel(file.updatedAt, messages)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function NewContextFile({
  threadRef: { environmentId, threadId },
  paths,
  openAfterCreate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly paths: ReadonlyArray<string>;
  readonly openAfterCreate: () => (path: string) => void;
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
    const onCreated = openAfterCreate();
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
  const problem = taken ? gt`A file with this name already exists.` : error;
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
          aria-label={gt`New file name`}
          placeholder="workflows/verify.md"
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
  threadRef,
  path,
  updatedAt,
  unsent,
  unsentLines,
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  /** Null once the file is gone from the folder. */
  readonly updatedAt: string | null;
  /** As of the last save: what the file list reports agents do not get, if anything. */
  readonly unsent: string | null;
  readonly unsentLines: number;
  readonly onBack: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const canWrite = useAtomValue(orchestratorEnvironment.writeFile.permissionAtom(environmentId));
  const write = useAtomCommand(orchestratorEnvironment.writeFile, { reportFailure: false });
  const address = { orchestratorThreadId: threadId, path };
  const query = useEnvironmentQuery(
    orchestratorEnvironment.readFile({ environmentId, input: address }),
    messages,
  );
  const isMarkdown = isMarkdownContextPath(path);
  const openFile = useOrchestratorPanelStore(
    (state) => state.openFileByThreadKey[threadKey(threadRef)],
  );
  const mode = openFile?.mode ?? "edit";
  const draft = openFile?.draft ?? null;
  const saving = openFile?.saving ?? false;
  const updateFile = useOrchestratorPanelStore((state) => state.updateOpenFile);
  // What this editor saved, until the file is read again.
  const [saved, setSaved] = useState<{
    readonly replaced: string;
    readonly text: string;
    readonly version: string;
  } | null>(null);
  const saveError = openFile?.saveError ?? null;
  const seenUpdatedAtRef = useRef(updatedAt);
  const file = query.error
    ? null
    : saved !== null && query.data?.version === saved.replaced
      ? saved
      : (query.data ?? saved);
  const dirty = draft !== null && draft.text !== file?.text;
  const changedElsewhere = dirty && file !== null && draft.version !== file.version;
  const currentText = draft?.text ?? file?.text ?? "";
  const effectiveMode: "preview" | "edit" =
    isMarkdown && (!canWrite || mode === "preview") ? "preview" : "edit";
  const { refresh } = query;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads the open file from the server when an agent changes it on disk
  useEffect(() => {
    if (updatedAt === seenUpdatedAtRef.current) return;
    seenUpdatedAtRef.current = updatedAt;
    refresh();
  }, [refresh, updatedAt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a successful server read can absorb a draft written by another client
  useEffect(() => {
    if (
      draft !== null &&
      file !== null &&
      file === query.data &&
      query.isSuccess &&
      !query.isPending &&
      draft.text === file.text
    ) {
      updateFile(threadRef, path, { draft: null });
    }
  }, [draft, file, path, query.data, query.isPending, query.isSuccess, threadRef, updateFile]);

  const reload = () => {
    updateFile(threadRef, path, { draft: null, saveError: null });
    refresh();
  };
  const save = async () => {
    if (draft === null || file === null || !dirty || changedElsewhere || saving) return;
    updateFile(threadRef, path, { saving: true });
    const result = await write({
      environmentId,
      input: { ...address, text: draft.text, expectedVersion: draft.version },
    });
    if (result._tag === "Failure") {
      updateFile(threadRef, path, {
        saving: false,
        saveError: formatEnvironmentQueryError(result.cause, messages),
      });
      refresh();
      return;
    }
    if (result.value.version !== null) {
      setSaved({ replaced: draft.version, text: draft.text, version: result.value.version });
    }
    updateFile(threadRef, path, { draft: null, saving: false, saveError: null });
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "s"
    ) {
      event.preventDefault();
      if (canWrite && dirty && !changedElsewhere && !saving) {
        void save();
      }
    }
  };
  const back = async () => {
    const api = readLocalApi();
    if (dirty && api && !(await api.dialogs.confirm(gt`Discard your unsaved edits?`))) return;
    onBack();
  };
  const remove = async () => {
    const api = readLocalApi();
    if (!api || file === null || saving) return;
    const confirmed = await api.dialogs.confirm(gt`Delete "${{ path }}"?`, {
      variant: "destructive",
    });
    if (!confirmed) return;
    updateFile(threadRef, path, { saving: true });
    const result = await write({
      environmentId,
      input: { ...address, text: null, expectedVersion: file.version },
    });
    if (result._tag === "Failure") {
      updateFile(threadRef, path, {
        saving: false,
        saveError: formatEnvironmentQueryError(result.cause, messages),
      });
      return;
    }
    onBack();
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3" onKeyDown={handleKeyDown}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Back to files`}
          disabled={saving}
          onClick={() => void back()}
        >
          <ChevronLeftIcon />
        </Button>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-xs">
          <MiddleTruncate value={path} />
          {dirty ? (
            <Badge size="sm" variant="warning">
              <T>Unsaved</T>
            </Badge>
          ) : null}
        </span>
        {isMarkdown && canWrite ? (
          <ToggleGroup
            aria-label={gt`Document view mode`}
            value={[effectiveMode]}
            onValueChange={([next]) => {
              if (next === "preview" || next === "edit")
                updateFile(threadRef, path, { mode: next });
            }}
          >
            <Toggle value="preview">
              <EyeIcon aria-hidden className="size-3.5" />
              <span>{gt({ context: "markdown view mode" })`Preview`}</span>
            </Toggle>
            <Toggle value="edit">
              <PencilIcon aria-hidden className="size-3.5" />
              <span>{gt({ context: "markdown view mode" })`Edit`}</span>
            </Toggle>
          </ToggleGroup>
        ) : null}
        {canWrite ? (
          <>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Delete ${{ path }}`}
                  disabled={file === null || saving}
                  onClick={() => void remove()}
                />
              }
              label={gt`Delete ${{ path }}`}
            >
              <Trash2Icon />
            </SharedTooltipTrigger>
            {effectiveMode === "edit" || dirty ? (
              <Button
                size="xs"
                disabled={!dirty || file === null || changedElsewhere || saving}
                onClick={() => void save()}
              >
                {saving ? <Spinner className="size-3" /> : null}
                {gt`Save`}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>

      {query.error || changedElsewhere || saveError !== null ? (
        <div role="alert" className="flex items-center gap-2 text-destructive-foreground text-sm">
          <span className="min-w-0 flex-1">
            {query.error ??
              (changedElsewhere
                ? gt`This file changed since you started editing. Reload to see it, and lose your edits.`
                : saveError)}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={saving}
            onClick={query.error ? refresh : reload}
          >
            {query.error ? gt`Retry` : gt({ context: "reload a file from disk" })`Reload`}
          </Button>
        </div>
      ) : null}

      {unsent ? (
        <div role="status" className="grid gap-0.5 text-xs">
          <p className="font-medium text-warning-foreground">{unsent}</p>
          {unsentLines > 0 ? (
            <p className="text-muted-foreground">
              {gt`This file is over ${{ limit: ORCHESTRATOR_PREFERENCES_MAX_CHARS.toLocaleString(locale) }} characters, and agents get only the whole lines that fit. Shorten it so every preference applies.`}
            </p>
          ) : null}
        </div>
      ) : null}

      {file === null && draft === null ? (
        query.error ? null : (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        )
      ) : effectiveMode === "preview" ? (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border/60 bg-background/40 p-3 text-sm">
          {currentText.trim() === "" ? (
            <div className="grid justify-items-center gap-2 py-8 text-center">
              <p className="text-muted-foreground text-sm">
                <T>This file is empty.</T>
              </p>
              {canWrite ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => updateFile(threadRef, path, { mode: "edit" })}
                >
                  <PencilIcon aria-hidden />
                  <span>{gt({ context: "markdown view mode" })`Edit`}</span>
                </Button>
              ) : null}
            </div>
          ) : (
            <ChatMarkdown
              text={currentText}
              cwd={undefined}
              environmentId={environmentId}
              threadRef={threadRef}
            />
          )}
        </div>
      ) : (
        <Textarea
          aria-label={path}
          className="min-h-80 flex-1"
          spellCheck={false}
          maxLength={ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS}
          readOnly={!canWrite}
          disabled={saving}
          value={currentText}
          onChange={(event) => {
            const text = event.target.value;
            const version = draft?.version ?? file?.version;
            if (version !== undefined) {
              updateFile(threadRef, path, {
                draft: text === file?.text ? null : { text, version },
              });
            }
          }}
        />
      )}
    </div>
  );
}
