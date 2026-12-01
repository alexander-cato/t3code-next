import type * as MonacoModule from "monaco-editor";

import type { FileSaveTarget } from "../fileSaveSessions";
import type { Monaco } from "./loadMonaco";
import { workspaceModelPath } from "./monacoSupport";

interface ModelEntry {
  readonly model: MonacoModule.editor.ITextModel;
  readonly target: FileSaveTarget;
  refs: number;
  /** Set while T3 Code writes the file's current contents in, so the write is not saved back. */
  applyingExternal: boolean;
}

// One model per file, shared by its editor and by editors that import it, so a rename's edits
// and the open editor never disagree.
const entries = new Map<string, ModelEntry>();

export interface WorkspaceModel {
  readonly model: MonacoModule.editor.ITextModel;
  readonly release: () => void;
}

export function acquireWorkspaceModel(
  monaco: Monaco,
  target: FileSaveTarget,
  contents: string,
): WorkspaceModel {
  const uri = monaco.Uri.from({
    scheme: "file",
    path: workspaceModelPath(target.environmentId, target.cwd, target.relativePath),
  });
  const key = uri.toString();
  let entry = entries.get(key);
  if (!entry || entry.model.isDisposed()) {
    entry = {
      // Undefined language lets Monaco pick one from the file name, as it does for VS Code.
      model: monaco.editor.createModel(contents, undefined, uri),
      target,
      refs: 0,
      applyingExternal: false,
    };
    entries.set(key, entry);
  }
  const held = entry;
  held.refs += 1;
  let released = false;
  return {
    model: held.model,
    release: () => {
      if (released) return;
      released = true;
      held.refs -= 1;
      if (held.refs > 0) return;
      if (entries.get(key) === held) entries.delete(key);
      held.model.dispose();
    },
  };
}

export function workspaceModelTarget(resource: MonacoModule.Uri): FileSaveTarget | null {
  return entries.get(resource.toString())?.target ?? null;
}

/** Whether the model's latest change came from T3 Code rather than from editing. */
export function isApplyingExternalContents(model: MonacoModule.editor.ITextModel): boolean {
  return entries.get(model.uri.toString())?.applyingExternal === true;
}

/** Replaces a model's text with the file's current contents, keeping undo history. */
export function applyExternalContents(model: MonacoModule.editor.ITextModel, contents: string) {
  if (model.getValue() === contents) return;
  const entry = entries.get(model.uri.toString());
  if (entry) entry.applyingExternal = true;
  try {
    model.pushEditOperations(
      [],
      [{ range: model.getFullModelRange(), text: contents }],
      () => null,
    );
  } finally {
    if (entry) entry.applyingExternal = false;
  }
}
