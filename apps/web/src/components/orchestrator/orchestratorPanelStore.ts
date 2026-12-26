import { threadKey } from "@t3tools/client-runtime/state/entities";
import { useRightPanelStore } from "../../rightPanelStore";
import type { ProjectTaskState } from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

type OrchestratorPanelView = "work" | "history" | "context";

interface ContextFileDraft {
  readonly text: string;
  readonly version: string;
}

interface OpenContextFile {
  readonly path: string;
  readonly mode: "preview" | "edit";
  readonly draft?: ContextFileDraft | null;
  readonly saving?: boolean;
  readonly saveError?: string | null;
}

interface OrchestratorPanelStoreState {
  workByThreadKey: Record<string, { filter: ProjectTaskState | "all"; revision: number }>;
  viewByThreadKey: Record<string, OrchestratorPanelView>;
  openFileByThreadKey: Record<string, OpenContextFile>;
  setView: (ref: ScopedThreadRef, view: OrchestratorPanelView) => void;
  setOpenFile: (ref: ScopedThreadRef, openFile: OpenContextFile | null) => void;
  updateOpenFile: (
    ref: ScopedThreadRef,
    path: string,
    change: Partial<Omit<OpenContextFile, "path">>,
  ) => void;
}

export const useOrchestratorPanelStore = create<OrchestratorPanelStoreState>()((set) => ({
  workByThreadKey: {},
  viewByThreadKey: {},
  openFileByThreadKey: {},
  setView: (ref, view) =>
    set((state) => ({
      viewByThreadKey: { ...state.viewByThreadKey, [threadKey(ref)]: view },
    })),
  setOpenFile: (ref, openFile) =>
    set((state) => {
      const key = threadKey(ref);
      if (openFile === null) {
        const { [key]: _removed, ...rest } = state.openFileByThreadKey;
        return { openFileByThreadKey: rest };
      }
      return { openFileByThreadKey: { ...state.openFileByThreadKey, [key]: openFile } };
    }),
  updateOpenFile: (ref, path, change) =>
    set((state) => {
      const key = threadKey(ref);
      const openFile = state.openFileByThreadKey[key];
      if (openFile?.path !== path) return state;
      return {
        openFileByThreadKey: { ...state.openFileByThreadKey, [key]: { ...openFile, ...change } },
      };
    }),
}));

/** An explicit destination resets the list. Back reselects the existing slot instead. */
export function openWork(
  ref: ScopedThreadRef,
  kind: "hub" | "project-tasks" | "subagents",
  filter: ProjectTaskState | "all" = "all",
) {
  const key = threadKey(ref);
  useOrchestratorPanelStore.setState((state) => ({
    viewByThreadKey: { ...state.viewByThreadKey, [key]: "work" },
    workByThreadKey: {
      ...state.workByThreadKey,
      [key]: { filter, revision: (state.workByThreadKey[key]?.revision ?? 0) + 1 },
    },
  }));
  useRightPanelStore.getState().open(ref, kind);
}
