import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JsDebuggerBreakpoints } from "@t3tools/contracts/jsDebugger";
import { create } from "zustand";

import { normalizeBreakpointLines } from "./monacoSupport";

export interface JsDebuggerWorkspace {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

export interface JsDebuggerRun {
  readonly runId: string;
  readonly relativePath: string;
  /** Breakpoints when the run started; later changes reach the session as control requests. */
  readonly breakpoints: ReadonlyArray<JsDebuggerBreakpoints>;
}

interface JsDebuggerStoreState {
  /** Breakpoint lines by workspace key, then workspace-relative path. */
  readonly breakpoints: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<number>>>>>;
  readonly runs: Readonly<Record<string, JsDebuggerRun>>;
  readonly setBreakpoints: (
    workspace: JsDebuggerWorkspace,
    relativePath: string,
    lines: Iterable<number>,
  ) => void;
  readonly startRun: (workspace: JsDebuggerWorkspace, relativePath: string) => JsDebuggerRun;
  readonly closeRun: (workspace: JsDebuggerWorkspace) => void;
}

export function jsDebuggerWorkspaceKey({ environmentId, cwd }: JsDebuggerWorkspace): string {
  return `${environmentId}\u0000${cwd}`;
}

let nextRun = 0;

export const useJsDebuggerStore = create<JsDebuggerStoreState>()((set, get) => ({
  breakpoints: {},
  runs: {},
  setBreakpoints: (workspace, relativePath, lines) => {
    const key = jsDebuggerWorkspaceKey(workspace);
    const next = normalizeBreakpointLines(lines);
    set((state) => {
      const files = { ...state.breakpoints[key] };
      if (next.length === 0) delete files[relativePath];
      else files[relativePath] = next;
      return { breakpoints: { ...state.breakpoints, [key]: files } };
    });
  },
  startRun: (workspace, relativePath) => {
    const key = jsDebuggerWorkspaceKey(workspace);
    const files = get().breakpoints[key] ?? {};
    nextRun += 1;
    const run: JsDebuggerRun = {
      runId: `${Date.now().toString(36)}-${nextRun}-${Math.random().toString(36).slice(2, 10)}`,
      relativePath,
      breakpoints: Object.entries(files).map(([path, lines]) => ({ relativePath: path, lines })),
    };
    set((state) => ({ runs: { ...state.runs, [key]: run } }));
    return run;
  },
  closeRun: (workspace) => {
    const key = jsDebuggerWorkspaceKey(workspace);
    set((state) => {
      const runs = { ...state.runs };
      delete runs[key];
      return { runs };
    });
  },
}));

const NO_LINES: ReadonlyArray<number> = [];

export function useBreakpointLines(
  workspace: JsDebuggerWorkspace,
  relativePath: string,
): ReadonlyArray<number> {
  const key = jsDebuggerWorkspaceKey(workspace);
  return useJsDebuggerStore((state) => state.breakpoints[key]?.[relativePath] ?? NO_LINES);
}

export function useActiveJsDebuggerRun(workspace: JsDebuggerWorkspace): JsDebuggerRun | null {
  const key = jsDebuggerWorkspaceKey(workspace);
  return useJsDebuggerStore((state) => state.runs[key] ?? null);
}
