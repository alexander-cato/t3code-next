import { isJsDebuggerScriptPath } from "@t3tools/contracts/jsDebugger";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useLocale, plural, part } from "gt-react";
import { BugIcon, CircleXIcon, TriangleAlertIcon } from "lucide-react";
import type * as MonacoModule from "monaco-editor";
import { use, useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";

import { FileSurfaceFailure } from "../fileSurfaceChrome";
import {
  acquireFileSaveSession,
  changeFileSaveSession,
  type FilePendingListener,
  type FileSaveTarget,
  flushFileSaveSession,
  useFileSaveSession,
} from "../fileSaveSessions";
import { getProjectFileContents, setProjectFileQueryData } from "../projectFilesQueryState";
import { useJsDebuggerControl, useJsDebuggerRunState } from "./JsDebuggerPanel";
import {
  type JsDebuggerWorkspace,
  useBreakpointLines,
  useJsDebuggerStore,
} from "./jsDebuggerStore";
import { loadMonaco, type Monaco, recheckScripts, registerEditorNavigation } from "./loadMonaco";
import {
  acquireWorkspaceModel,
  applyExternalContents,
  isApplyingExternalContents,
  type WorkspaceModel,
  workspaceModelTarget,
} from "./monacoModels";
import {
  isTypeScriptLikePath,
  type Problem,
  type ProblemSeverity,
  problemCounts,
  relativeImportSpecifiers,
  sortProblems,
} from "./monacoSupport";
import { applyMonacoTheme } from "./monacoTheme";
import { MonacoProblemsPanel } from "./MonacoProblemsPanel";
import { loadRelatedModels } from "./relatedModels";
import "./monaco.css";

export interface MonacoFileEditorProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly contents: string;
  readonly readOnly: boolean;
  readonly canDebug: boolean;
  readonly resolvedTheme: "light" | "dark";
  readonly wordWrap: boolean;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly onPendingChange: FilePendingListener;
  /** Hands the panel a way to move focus into the editor, or null once it is gone. */
  readonly onFocusChange: (focus: (() => void) | null) => void;
}

type LoadResult = { readonly monaco: Monaco } | { readonly error: unknown };

const loads = new Map<string, Promise<LoadResult>>();

function loadMonacoResult(locale: string): Promise<LoadResult> {
  let load = loads.get(locale);
  if (!load) {
    load = loadMonaco(locale).then(
      (monaco) => ({ monaco }),
      (error: unknown) => {
        loads.delete(locale);
        return { error };
      },
    );
    loads.set(locale, load);
  }
  return load;
}

export default function MonacoFileEditor(props: MonacoFileEditorProps) {
  const gt = useGT();
  const locale = useLocale();
  const [, setRetry] = useState(0);
  const result = use(loadMonacoResult(locale));
  if ("error" in result) {
    return (
      <FileSurfaceFailure
        message={gt`The IDE editor could not load. Check your connection and try again.`}
        onRetry={() => setRetry((value) => value + 1)}
      />
    );
  }
  return <MonacoSurface {...props} monaco={result.monaco} />;
}

const SEVERITIES: ReadonlyArray<readonly [number, ProblemSeverity]> = [
  [8, "error"],
  [4, "warning"],
  [2, "info"],
  [1, "hint"],
];

function toProblem(marker: MonacoModule.editor.IMarker): Problem {
  const code = typeof marker.code === "object" ? marker.code.value : marker.code;
  return {
    // oxlint-disable-next-line typescript/no-unsafe-enum-comparison -- Monaco loads lazily, so its MarkerSeverity enum has no runtime import here.
    severity: SEVERITIES.find(([value]) => value === marker.severity)?.[1] ?? "info",
    message: marker.message,
    source: marker.source ?? null,
    code: code ?? null,
    line: marker.startLineNumber,
    column: marker.startColumn,
  };
}

function codeFont(): { readonly fontFamily: string; readonly fontSize: number } {
  const style = getComputedStyle(document.documentElement);
  const fontSize = Number.parseFloat(style.getPropertyValue("--font-size-code"));
  return {
    fontFamily: style.getPropertyValue("--font-mono").trim() || "monospace",
    fontSize: Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 12,
  };
}

function MonacoSurface(props: MonacoFileEditorProps & { readonly monaco: Monaco }) {
  const {
    monaco,
    environmentId,
    cwd,
    relativePath,
    threadRef,
    contents,
    readOnly,
    canDebug,
    resolvedTheme,
    wordWrap,
    revealLine,
    revealRequestId,
    onPendingChange,
    onFocusChange,
  } = props;
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<MonacoModule.editor.IStandaloneCodeEditor | null>(null);
  const [model, setModel] = useState<MonacoModule.editor.ITextModel | null>(null);
  const [problems, setProblems] = useState<ReadonlyArray<Problem>>([]);
  const [problemsOpen, setProblemsOpen] = useState(false);
  const saveTarget: FileSaveTarget = { environmentId, cwd, relativePath };
  const workspace: JsDebuggerWorkspace = { environmentId, cwd };
  const debuggable = canDebug && isJsDebuggerScriptPath(relativePath);
  useFileSaveSession(saveTarget, onPendingChange);

  const breakpointLines = useBreakpointLines(workspace, relativePath);
  const setBreakpoints = useJsDebuggerStore((store) => store.setBreakpoints);
  const startRun = useJsDebuggerStore((store) => store.startRun);
  const runState = useJsDebuggerRunState(workspace);
  const control = useJsDebuggerControl(workspace);
  const pausedFrame = runState?.status === "paused" ? runState.pause?.frames[0] : undefined;
  const pausedLine = pausedFrame?.relativePath === relativePath ? pausedFrame.line : null;

  const saveEdit = useStableCallback((target: FileSaveTarget, value: string) => {
    if (readOnly) return;
    const { environmentId, cwd, relativePath } = target;
    // Every edit is stored as it happens, so the stored text is what this edit was made in.
    const shown = getProjectFileContents(environmentId, cwd, relativePath) ?? "";
    setProjectFileQueryData(environmentId, cwd, relativePath, value, shown);
    changeFileSaveSession(target, value);
  });
  const toggleBreakpoint = useStableCallback((line: number) => {
    const next = breakpointLines.includes(line)
      ? breakpointLines.filter((existing) => existing !== line)
      : [...breakpointLines, line];
    setBreakpoints(workspace, relativePath, next);
  });
  const runDebugCommand = useStableCallback(
    (command: "start" | "stop" | "stepOver" | "stepInto" | "stepOut") => {
      const sessionId = runState?.sessionId ?? null;
      if (command === "start") {
        if (runState?.status === "paused" && sessionId !== null) {
          void control(sessionId, { _tag: "continue" });
        } else if (runState === null || runState.status === "exited") {
          startRun(workspace, relativePath);
        }
        return;
      }
      if (sessionId === null) return;
      if (command === "stop") void control(sessionId, { _tag: "stop" });
      else if (runState?.status === "paused") void control(sessionId, { _tag: command });
    },
  );
  const navigate = useStableCallback((resource: MonacoModule.Uri, line: number | null) => {
    const target = workspaceModelTarget(resource);
    if (!target || target.environmentId !== environmentId || target.cwd !== cwd) return false;
    useRightPanelStore.getState().openFile(threadRef, target.relativePath, line ?? undefined);
    return true;
  });

  // The surface is keyed by file and theme, so the editor is built once from the first props;
  // later option changes go through updateOptions below.
  const createEditor = useStableCallback((container: HTMLElement) => {
    const held = acquireWorkspaceModel(monaco, saveTarget, contents);
    const instance = monaco.editor.create(container, {
      model: held.model,
      readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      glyphMargin: debuggable,
      lightbulb: { enabled: monaco.editor.ShowLightbulbIconMode.OnCode },
      wordWrap: wordWrap ? "on" : "off",
      padding: { top: 8 },
      ariaLabel: gt`Editor for ${{ path: relativePath }}`,
      ...codeFont(),
    });
    const disposables: MonacoModule.IDisposable[] = [
      held.model.onDidChangeContent(() => {
        if (isApplyingExternalContents(held.model)) return;
        saveEdit(saveTarget, held.model.getValue());
      }),
    ];
    instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () =>
      flushFileSaveSession(saveTarget),
    );
    if (debuggable) {
      const actions = [
        ["t3.debug.start", gt`Start or continue debugging`, monaco.KeyCode.F5, "start"],
        ["t3.debug.stop", gt`Stop debugging`, monaco.KeyMod.Shift | monaco.KeyCode.F5, "stop"],
        ["t3.debug.stepOver", gt`Step over`, monaco.KeyCode.F10, "stepOver"],
        ["t3.debug.stepInto", gt`Step into`, monaco.KeyCode.F11, "stepInto"],
        ["t3.debug.stepOut", gt`Step out`, monaco.KeyMod.Shift | monaco.KeyCode.F11, "stepOut"],
      ] as const;
      for (const [id, label, keybinding, command] of actions) {
        disposables.push(
          instance.addAction({
            id,
            label,
            keybindings: [keybinding],
            run: () => runDebugCommand(command),
          }),
        );
      }
      disposables.push(
        instance.addAction({
          id: "t3.debug.toggleBreakpoint",
          label: gt`Toggle breakpoint`,
          keybindings: [monaco.KeyCode.F9],
          run: (current) => {
            const line = current.getPosition()?.lineNumber;
            if (line !== undefined) toggleBreakpoint(line);
          },
        }),
        instance.onMouseDown((event) => {
          if (event.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
          const line = event.target.position?.lineNumber;
          if (line !== undefined) toggleBreakpoint(line);
        }),
      );
    }
    const unregisterNavigation = registerEditorNavigation(instance, navigate);
    setEditor(instance);
    setModel(held.model);
    onFocusChange(() => instance.focus());
    return () => {
      onFocusChange(null);
      unregisterNavigation();
      for (const disposable of disposables) disposable.dispose();
      instance.dispose();
      held.release();
      setEditor(null);
      setModel(null);
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the Monaco editor on its DOM node and disposes it on unmount
  useEffect(() => {
    const container = containerRef.current;
    return container ? createEditor(container) : undefined;
  }, [createEditor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the app theme's colors to Monaco's global theme
  useEffect(() => {
    applyMonacoTheme(monaco, resolvedTheme);
  }, [monaco, resolvedTheme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes option changes into the Monaco editor instance
  useEffect(() => {
    editor?.updateOptions({ readOnly, wordWrap: wordWrap ? "on" : "off" });
  }, [editor, readOnly, wordWrap]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes external file changes (agent edits, refreshes) into the Monaco model
  useEffect(() => {
    if (model) applyExternalContents(model, contents);
  }, [model, contents]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the Monaco cursor to a line another surface asked to reveal
  useEffect(() => {
    if (!editor || revealLine === null) return;
    editor.revealLineInCenter(revealLine);
    editor.setPosition({ lineNumber: revealLine, column: 1 });
  }, [
    editor,
    revealLine,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a repeated request for the same line reveals it again
    revealRequestId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors Monaco's diagnostics for this model into the problems list
  useEffect(() => {
    if (!model) return;
    const update = () =>
      setProblems(
        sortProblems(monaco.editor.getModelMarkers({ resource: model.uri }).map(toProblem)),
      );
    update();
    const subscription = monaco.editor.onDidChangeMarkers((resources) => {
      if (resources.some((resource) => resource.toString() === model.uri.toString())) update();
    });
    return () => subscription.dispose();
  }, [monaco, model]);

  const importKey = isTypeScriptLikePath(relativePath)
    ? relativeImportSpecifiers(contents).join("\n")
    : "";
  const loadRelated = useStableCallback((specifiers: ReadonlyArray<string>) => {
    const abort = new AbortController();
    const held: WorkspaceModel[] = [];
    const releases: Array<() => void> = [];
    void loadRelatedModels(monaco, saveTarget, specifiers, abort.signal).then((models) => {
      if (abort.signal.aborted) {
        for (const related of models) related.release();
        return;
      }
      held.push(...models);
      if (models.length > 0) recheckScripts(monaco);
      for (const related of models) {
        const target = workspaceModelTarget(related.model.uri);
        if (!target) continue;
        let releaseSave: (() => void) | null = null;
        // A rename edits imported files too; they save like the open one.
        const subscription = related.model.onDidChangeContent(() => {
          if (isApplyingExternalContents(related.model) || readOnly) return;
          if (releaseSave === null) releaseSave = acquireFileSaveSession(target, onPendingChange);
          saveEdit(target, related.model.getValue());
        });
        releases.push(() => {
          subscription.dispose();
          releaseSave?.();
        });
      }
    });
    return () => {
      abort.abort();
      for (const release of releases) release();
      for (const related of held) related.release();
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads imported workspace files into Monaco so language services see across files
  useEffect(
    () => (importKey ? loadRelated(importKey.split("\n")) : undefined),
    [importKey, loadRelated],
  );

  const breakpointDecorations = useRef<MonacoModule.editor.IEditorDecorationsCollection | null>(
    null,
  );
  const pausedDecoration = useRef<MonacoModule.editor.IEditorDecorationsCollection | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws breakpoints as Monaco decorations, which then track edits
  useEffect(() => {
    if (!editor || !debuggable) return;
    let collection = breakpointDecorations.current;
    if (collection === null) {
      collection = editor.createDecorationsCollection();
      breakpointDecorations.current = collection;
    }
    collection.set(
      breakpointLines.map((line) => ({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          glyphMarginClassName: "t3-monaco-breakpoint",
          glyphMarginHoverMessage: { value: gt`Breakpoint` },
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      })),
    );
  }, [editor, debuggable, breakpointLines, monaco, gt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the line the debugger is paused on and scrolls it into view
  useEffect(() => {
    if (!editor || !debuggable) return;
    let collection = pausedDecoration.current;
    if (collection === null) {
      collection = editor.createDecorationsCollection();
      pausedDecoration.current = collection;
    }
    if (pausedLine === null) {
      collection.clear();
      return;
    }
    collection.set([
      {
        range: new monaco.Range(pausedLine, 1, pausedLine, 1),
        options: {
          isWholeLine: true,
          className: "t3-monaco-paused-line",
          glyphMarginClassName: "t3-monaco-paused-glyph",
        },
      },
    ]);
    editor.revealLineInCenterIfOutsideViewport(pausedLine);
  }, [editor, debuggable, pausedLine, monaco]);

  const syncBreakpointsAfterEdit = useStableCallback(() => {
    const collection = breakpointDecorations.current;
    if (!collection) return;
    const lines = collection.getRanges().map((range) => range.startLineNumber);
    const unchanged =
      lines.length === breakpointLines.length &&
      lines.every((line, index) => line === breakpointLines[index]);
    if (!unchanged) setBreakpoints(workspace, relativePath, lines);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- breakpoints follow their lines as edits move them
  useEffect(() => {
    if (!model || !debuggable) return;
    const subscription = model.onDidChangeContent(syncBreakpointsAfterEdit);
    return () => subscription.dispose();
  }, [model, debuggable, syncBreakpointsAfterEdit]);

  const counts = problemCounts(problems);
  const revealProblem = (problem: Problem) => {
    if (!editor) return;
    editor.setPosition({ lineNumber: problem.line, column: problem.column });
    editor.revealLineInCenter(problem.line);
    editor.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-file-editor data-monaco-file-editor>
      <div ref={containerRef} className="min-h-0 flex-1" />
      {problemsOpen ? <MonacoProblemsPanel problems={problems} onSelect={revealProblem} /> : null}
      <div className="flex h-6 shrink-0 items-center gap-1 border-t px-1 text-2xs text-muted-foreground">
        <button
          type="button"
          className={cn(
            "flex h-5 items-center gap-1.5 rounded px-1.5 hover:bg-accent hover:text-foreground",
            problemsOpen && "bg-accent text-foreground",
          )}
          aria-pressed={problemsOpen}
          aria-label={gt`${plural({ errors: counts.errors }, { one: part`${{ errors: counts.errors }} error`, other: part`${{ errors: counts.errors }} errors` })}, ${plural({ warnings: counts.warnings }, { one: part`${{ warnings: counts.warnings }} warning`, other: part`${{ warnings: counts.warnings }} warnings` })}. Show problems`}
          onClick={() => setProblemsOpen((open) => !open)}
        >
          <CircleXIcon className={cn("size-3", counts.errors > 0 && "text-destructive")} />
          <span>{counts.errors}</span>
          <TriangleAlertIcon className={cn("size-3", counts.warnings > 0 && "text-warning")} />
          <span>{counts.warnings}</span>
        </button>
        {readOnly ? <span className="px-1.5">{gt`Read-only`}</span> : null}
        {debuggable ? (
          <button
            type="button"
            className="ms-auto flex h-5 items-center gap-1.5 rounded px-1.5 hover:bg-accent hover:text-foreground"
            onClick={() => runDebugCommand("start")}
          >
            <BugIcon className="size-3" />
            <span>
              {runState === null || runState.status === "exited"
                ? gt`Debug (F5)`
                : runState.status === "paused"
                  ? gt`Continue (F5)`
                  : gt`Debugging`}
            </span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
