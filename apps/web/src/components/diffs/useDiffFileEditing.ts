import type { FileDiffMetadata } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { fnv1a32 } from "~/lib/diffRendering";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";
import type {
  AnnotatableCodeViewAnnotation,
  AnnotatableCodeViewHandle,
  AnnotatableCodeViewProps,
} from "./AnnotatableCodeView";

export const createDiffEditor: EditorFactory<AnnotatableCodeViewAnnotation, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);

/** Where a diff file's working-tree side lives, as `projects.writeFile` names it. */
export interface DiffEditTarget {
  readonly cwd: string;
  readonly relativePath: string;
}

type EditDecision = "save" | "cancel";
const NO_KEYS: ReadonlySet<string> = new Set();
// A pathological undo stack is cut short rather than locking the panel.
const MAX_REVERT_STEPS = 100_000;

function withKey(keys: ReadonlySet<string>, key: string, present: boolean): ReadonlySet<string> {
  if (keys.has(key) === present) return keys;
  const next = new Set(keys);
  if (present) next.add(key);
  else next.delete(key);
  return next;
}

/**
 * Edits a diff file's working-tree side in place. Nothing reaches the disk until Save; Cancel and
 * leaving the diff discard the session, and Revert all unwinds it while it is open. A saved file
 * keeps showing its edited text until the refreshed diff for it arrives.
 */
export function useDiffFileEditing(input: {
  readonly scopeKey: string;
  readonly environmentId: EnvironmentId | null;
  readonly getHandle: () => AnnotatableCodeViewHandle | null;
  readonly resolveTarget: (filePath: string) => DiffEditTarget | null;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useEnvironmentScope(input.environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const [scopeKey, setScopeKey] = useState(input.scopeKey);
  const [editing, setEditing] = useState(NO_KEYS);
  const [dirty, setDirty] = useState(NO_KEYS);
  const [saving, setSaving] = useState(NO_KEYS);
  const [saved, setSaved] = useState<
    ReadonlyMap<
      string,
      { readonly original: FileDiffMetadata; readonly fileDiff: FileDiffMetadata }
    >
  >(new Map());
  const [decisions] = useState(() => new Map<string, EditDecision>());
  if (scopeKey !== input.scopeKey) {
    // The viewer remounts for another scope and drops its editors without saving.
    setScopeKey(input.scopeKey);
    setEditing(NO_KEYS);
    setDirty(NO_KEYS);
    setSaved(new Map());
    decisions.clear();
  }

  const finish = (fileKey: string, decision: EditDecision) => {
    decisions.set(fileKey, decision);
    setEditing((current) => withKey(current, fileKey, false));
  };

  const persist = async (fileKey: string, filePath: string, contents: string) => {
    const target = input.resolveTarget(filePath);
    if (input.environmentId === null || target === null) return false;
    setSaving((current) => withKey(current, fileKey, true));
    const result = await writeFile({
      environmentId: input.environmentId,
      input: { ...target, contents },
    });
    setSaving((current) => withKey(current, fileKey, false));
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save ${{ path: filePath }}`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      });
    }
    return false;
  };

  const onItemEditChange: NonNullable<AnnotatableCodeViewProps["onItemEditChange"]> = (
    event,
    item,
  ) => {
    const hasEdits = event.editor.canUndo;
    setDirty((current) => withKey(current, item.id, hasEdits));
  };

  const onItemEditComplete: NonNullable<AnnotatableCodeViewProps["onItemEditComplete"]> = (
    event,
    item,
  ) => {
    const decision = decisions.get(item.id);
    decisions.delete(item.id);
    setDirty((current) => withKey(current, item.id, false));
    if (decision !== "save" || item.type !== "diff" || !("fileDiff" in event)) return "reject";
    const contents = event.newFile?.contents;
    const filePath = item.fileDiff.name;
    if (contents === undefined || input.resolveTarget(filePath) === null) return "reject";
    // Highlighting is cached by key, so the edited text needs its own.
    event.fileDiff.cacheKey = `${item.fileDiff.cacheKey ?? item.id}:edited:${fnv1a32(contents)}`;
    const original = item.fileDiff;
    setSaved((current) => new Map(current).set(item.id, { original, fileDiff: event.fileDiff }));
    void persist(item.id, filePath, contents).then((ok) => {
      if (!ok) {
        setSaved((current) => {
          const next = new Map(current);
          next.delete(item.id);
          return next;
        });
      }
      input.onSaved();
    });
    return "accept";
  };

  const editor = (fileKey: string) => input.getHandle()?.getEditor(fileKey);

  return {
    canEdit: canWrite && input.environmentId !== null,
    isEditing: (fileKey: string) => editing.has(fileKey),
    isDirty: (fileKey: string) => dirty.has(fileKey),
    isSaving: (fileKey: string) => saving.has(fileKey),
    /** The saved text until a refreshed diff replaces the file it was edited from. */
    fileDiffFor: (fileKey: string, fileDiff: FileDiffMetadata) => {
      const entry = saved.get(fileKey);
      return entry !== undefined && entry.original === fileDiff ? entry.fileDiff : fileDiff;
    },
    start: (fileKey: string) => {
      decisions.delete(fileKey);
      setEditing((current) => withKey(current, fileKey, true));
    },
    save: (fileKey: string) => finish(fileKey, "save"),
    cancel: (fileKey: string) => finish(fileKey, "cancel"),
    undo: (fileKey: string) => editor(fileKey)?.undo(),
    revertAll: (fileKey: string) => {
      const current = editor(fileKey);
      if (!current) return;
      let steps = 0;
      while (current.canUndo && steps < MAX_REVERT_STEPS) {
        current.undo();
        steps += 1;
      }
    },
    onItemEditChange,
    onItemEditComplete,
  };
}
