import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { OrchestratorChatsFilter } from "./orchestratorWorkspace.logic";

type OrchestratorPanelView = "chats" | "context";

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
  viewByThreadKey: Record<string, OrchestratorPanelView>;
  filterByThreadKey: Record<string, OrchestratorChatsFilter>;
  revealSettledByThreadKey: Record<string, true>;
  openFileByThreadKey: Record<string, OpenContextFile>;
  setView: (ref: ScopedThreadRef, view: OrchestratorPanelView) => void;
  setFilter: (ref: ScopedThreadRef, filter: OrchestratorChatsFilter) => void;
  showAllChats: (ref: ScopedThreadRef) => void;
  revealSettled: (ref: ScopedThreadRef) => void;
  clearSettledReveal: (ref: ScopedThreadRef) => void;
  setOpenFile: (ref: ScopedThreadRef, openFile: OpenContextFile | null) => void;
  updateOpenFile: (
    ref: ScopedThreadRef,
    path: string,
    change: Partial<Omit<OpenContextFile, "path">>,
  ) => void;
}

export const useOrchestratorPanelStore = create<OrchestratorPanelStoreState>()((set) => ({
  viewByThreadKey: {},
  filterByThreadKey: {},
  revealSettledByThreadKey: {},
  openFileByThreadKey: {},
  setView: (ref, view) =>
    set((state) => ({
      viewByThreadKey: { ...state.viewByThreadKey, [threadKey(ref)]: view },
    })),
  setFilter: (ref, filter) =>
    set((state) => ({
      filterByThreadKey: { ...state.filterByThreadKey, [threadKey(ref)]: filter },
    })),
  showAllChats: (ref) =>
    set((state) => {
      const key = threadKey(ref);
      return {
        viewByThreadKey: { ...state.viewByThreadKey, [key]: "chats" },
        filterByThreadKey: { ...state.filterByThreadKey, [key]: "all" },
      };
    }),
  revealSettled: (ref) =>
    set((state) => {
      const key = threadKey(ref);
      return {
        viewByThreadKey: { ...state.viewByThreadKey, [key]: "chats" },
        filterByThreadKey: { ...state.filterByThreadKey, [key]: "all" },
        revealSettledByThreadKey: { ...state.revealSettledByThreadKey, [key]: true },
      };
    }),
  clearSettledReveal: (ref) =>
    set((state) => {
      const { [threadKey(ref)]: _revealed, ...pending } = state.revealSettledByThreadKey;
      return { revealSettledByThreadKey: pending };
    }),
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
