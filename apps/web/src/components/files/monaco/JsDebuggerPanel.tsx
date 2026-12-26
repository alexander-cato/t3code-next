import { useAtomValue } from "@effect/atom-react";
import type { JsDebuggerRunState } from "@t3tools/client-runtime/state/jsDebugger";
import type {
  JsDebuggerControlAction,
  JsDebuggerControlResult,
  JsDebuggerScope,
} from "@t3tools/contracts/jsDebugger";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowDownToDotIcon,
  ArrowUpFromDotIcon,
  PauseIcon,
  PlayIcon,
  Redo2Icon,
  RotateCcwIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useRef, useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { jsDebuggerEnvironment } from "~/state/jsDebugger";
import { useAtomCommand } from "~/state/use-atom-command";

import { FileSurfaceAction } from "../fileSurfaceChrome";
import {
  type JsDebuggerRun,
  type JsDebuggerWorkspace,
  jsDebuggerWorkspaceKey,
  useActiveJsDebuggerRun,
  useJsDebuggerStore,
} from "./jsDebuggerStore";

const NO_RUN_ATOM = Atom.make(AsyncResult.initial<JsDebuggerRunState, never>(false));

function runAtom(workspace: JsDebuggerWorkspace, run: JsDebuggerRun | null) {
  if (run === null) return NO_RUN_ATOM;
  return jsDebuggerEnvironment.run({
    environmentId: workspace.environmentId,
    input: {
      runId: run.runId,
      cwd: workspace.cwd,
      relativePath: run.relativePath,
      breakpoints: run.breakpoints,
    },
  });
}

/** The workspace's debug run; reading it keeps the run alive. */
export function useJsDebuggerRunState(workspace: JsDebuggerWorkspace): JsDebuggerRunState | null {
  const run = useActiveJsDebuggerRun(workspace);
  const result = useAtomValue(runAtom(workspace, run));
  return AsyncResult.getOrElse(result, () => null);
}

export function useJsDebuggerControl(workspace: JsDebuggerWorkspace) {
  const control = useAtomCommand(jsDebuggerEnvironment.control, { reportFailure: false });
  return async (
    sessionId: string,
    action: JsDebuggerControlAction,
  ): Promise<JsDebuggerControlResult | null> => {
    const result = await control({
      environmentId: workspace.environmentId,
      input: { sessionId, action },
    });
    return result._tag === "Success" ? result.value : null;
  };
}

const EXIT_REASONS = {
  unsupported_file: msg("Only JavaScript and TypeScript files can be debugged."),
  outside_workspace: msg("The file to debug must be inside the workspace."),
  spawn_failed: msg("Could not start Node.js. Check that node is installed on the host."),
  inspector_unavailable: msg("Node.js did not open its debugger in time."),
  disconnected: msg("The connection dropped, so the run was stopped."),
} as const;

function statusLabel(state: JsDebuggerRunState | null, resolve: MessageResolver): string {
  if (state === null || state.status === "starting") return resolve(msg("Starting…"));
  if (state.status === "running") return resolve(msg("Running"));
  if (state.status === "paused") {
    return state.pause?.exception ? resolve(msg("Paused on exception")) : resolve(msg("Paused"));
  }
  const reason = state.exitReason;
  if (reason !== null && reason in EXIT_REASONS) {
    return resolve(EXIT_REASONS[reason as keyof typeof EXIT_REASONS]);
  }
  return state.exitCode === null
    ? resolve(msg("Stopped"))
    : resolve(msg`Exited with code ${{ code: state.exitCode }}`);
}

interface EvaluationEntry {
  readonly id: number;
  readonly expression: string;
  readonly value: string;
  readonly isError: boolean;
}

function Variables(props: { readonly scopes: ReadonlyArray<JsDebuggerScope> }) {
  const gt = useGT();
  if (props.scopes.length === 0) {
    return <p className="px-2 py-1 text-muted-foreground">{gt`No variables`}</p>;
  }
  return (
    <>
      {props.scopes.map((scope, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- scopes have no identity, and each pause replaces the whole list
        <div key={`${scope.type}:${index}`}>
          <div className="px-2 pt-1 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
            {scope.type}
          </div>
          {scope.variables.map((variable) => (
            <div key={variable.name} className="flex gap-2 px-2 font-mono">
              <span className="shrink-0 text-foreground">{variable.name}</span>
              <span className="min-w-0 truncate text-muted-foreground">{variable.value}</span>
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

/** Controls, call stack, variables, and console for the workspace's JavaScript debug run. */
export function JsDebuggerPanel(props: {
  readonly workspace: JsDebuggerWorkspace;
  readonly threadRef: ScopedThreadRef;
}) {
  const { workspace, threadRef } = props;
  const gt = useGT();
  const m = useMessages();
  const run = useActiveJsDebuggerRun(workspace);
  const state = useJsDebuggerRunState(workspace);
  const control = useJsDebuggerControl(workspace);
  const startRun = useJsDebuggerStore((store) => store.startRun);
  const closeRun = useJsDebuggerStore((store) => store.closeRun);
  const breakpoints = useJsDebuggerStore(
    (store) => store.breakpoints[jsDebuggerWorkspaceKey(workspace)],
  );
  const [frameSelection, setFrameSelection] = useState<{
    readonly pause: JsDebuggerRunState["pause"];
    readonly index: number;
    readonly scopes: ReadonlyArray<JsDebuggerScope> | null;
  } | null>(null);
  const [evaluations, setEvaluations] = useState<ReadonlyArray<EvaluationEntry>>([]);
  const [expression, setExpression] = useState("");
  const consoleRef = useRef<HTMLDivElement>(null);

  const pause = state?.status === "paused" ? state.pause : null;
  const selectedIndex = frameSelection?.pause === pause ? frameSelection.index : 0;
  const selectedScopes =
    frameSelection?.pause === pause && frameSelection.scopes !== null
      ? frameSelection.scopes
      : selectedIndex === 0
        ? (pause?.scopes ?? [])
        : [];
  const sessionId = state?.sessionId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows execution: each new pause opens its file at the paused line
  useEffect(() => {
    const frame = pause?.frames[0];
    if (!frame?.relativePath) return;
    useRightPanelStore.getState().openFile(threadRef, frame.relativePath, frame.line);
  }, [pause, threadRef]);

  const sentBreakpoints = useRef<typeof breakpoints>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes breakpoint edits made during a run to the debug session on the host
  useEffect(() => {
    const previous = sentBreakpoints.current;
    sentBreakpoints.current = breakpoints;
    if (sessionId === null || previous === undefined || previous === breakpoints) return;
    const paths = new Set([...Object.keys(previous ?? {}), ...Object.keys(breakpoints ?? {})]);
    for (const relativePath of paths) {
      const lines = breakpoints?.[relativePath] ?? [];
      if (lines === previous?.[relativePath]) continue;
      void control(sessionId, { _tag: "setBreakpoints", breakpoints: { relativePath, lines } });
    }
  }, [breakpoints, sessionId, control]);

  if (run === null) return null;

  const send = (action: JsDebuggerControlAction) => {
    if (sessionId !== null) void control(sessionId, action);
  };
  const restart = () => {
    startRun(workspace, run.relativePath);
    setEvaluations([]);
  };
  const selectFrame = async (index: number) => {
    const frame = pause?.frames[index];
    if (!pause || !frame) return;
    setFrameSelection({ pause, index, scopes: index === 0 ? pause.scopes : null });
    if (frame.relativePath) {
      useRightPanelStore.getState().openFile(threadRef, frame.relativePath, frame.line);
    }
    if (index === 0 || sessionId === null) return;
    const result = await control(sessionId, { _tag: "scopes", frameIndex: index });
    setFrameSelection((current) =>
      current?.pause === pause && current.index === index
        ? { ...current, scopes: result?.scopes ?? [] }
        : current,
    );
  };
  const evaluate = async () => {
    const text = expression.trim();
    if (!text || sessionId === null) return;
    setExpression("");
    const result = await control(sessionId, {
      _tag: "evaluate",
      expression: text,
      frameIndex: pause ? selectedIndex : null,
    });
    setEvaluations((current) => [
      ...current,
      {
        id: current.length,
        expression: text,
        value: result?.value ?? gt`The debugger could not evaluate this.`,
        isError: result === null || result.isError === true,
      },
    ]);
    queueMicrotask(() => consoleRef.current?.scrollTo({ top: consoleRef.current.scrollHeight }));
  };

  const exited = state?.status === "exited";
  const paused = state?.status === "paused";
  return (
    <section
      aria-label={gt`JavaScript debugger`}
      className="flex h-64 shrink-0 flex-col border-t bg-background text-xs"
      data-js-debugger-panel
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
        <span className="min-w-0 truncate font-medium">{run.relativePath}</span>
        <span
          className={cn(
            "min-w-0 truncate text-muted-foreground",
            pause?.exception && "text-destructive",
          )}
          role="status"
        >
          {statusLabel(state, m)}
        </span>
        <div className="ms-auto flex shrink-0 items-center">
          {exited ? (
            <FileSurfaceAction label={gt`Run again`} onPress={restart}>
              <RotateCcwIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : (
            <>
              {paused ? (
                <FileSurfaceAction
                  label={gt`Continue (F5)`}
                  onPress={() => send({ _tag: "continue" })}
                >
                  <PlayIcon className="size-3.5" />
                </FileSurfaceAction>
              ) : (
                <FileSurfaceAction
                  label={gt`Pause`}
                  disabled={sessionId === null}
                  onPress={() => send({ _tag: "pause" })}
                >
                  <PauseIcon className="size-3.5" />
                </FileSurfaceAction>
              )}
              <FileSurfaceAction
                label={gt`Step over (F10)`}
                disabled={!paused}
                onPress={() => send({ _tag: "stepOver" })}
              >
                <Redo2Icon className="size-3.5" />
              </FileSurfaceAction>
              <FileSurfaceAction
                label={gt`Step into (F11)`}
                disabled={!paused}
                onPress={() => send({ _tag: "stepInto" })}
              >
                <ArrowDownToDotIcon className="size-3.5" />
              </FileSurfaceAction>
              <FileSurfaceAction
                label={gt`Step out (Shift+F11)`}
                disabled={!paused}
                onPress={() => send({ _tag: "stepOut" })}
              >
                <ArrowUpFromDotIcon className="size-3.5" />
              </FileSurfaceAction>
              <FileSurfaceAction label={gt`Restart`} onPress={restart}>
                <RotateCcwIcon className="size-3.5" />
              </FileSurfaceAction>
              <FileSurfaceAction
                label={gt`Stop (Shift+F5)`}
                disabled={sessionId === null}
                onPress={() => send({ _tag: "stop" })}
              >
                <SquareIcon className="size-3.5" />
              </FileSurfaceAction>
            </>
          )}
          <FileSurfaceAction label={gt`Close debugger`} onPress={() => closeRun(workspace)}>
            <XIcon className="size-3.5" />
          </FileSurfaceAction>
        </div>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className="min-h-0 overflow-auto border-b sm:border-e sm:border-b-0">
          <h3 className="px-2 pt-1.5 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
            {gt`Call stack`}
          </h3>
          {pause ? (
            <ol>
              {pause.frames.map((frame, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- a recursive call repeats a frame's location; each pause replaces the list
                <li key={`${index}:${frame.url}:${frame.line}`}>
                  <button
                    type="button"
                    className={cn(
                      "flex w-full gap-2 px-2 py-0.5 text-start hover:bg-accent",
                      index === selectedIndex && "bg-accent",
                    )}
                    onClick={() => void selectFrame(index)}
                  >
                    <span className="shrink-0 font-mono">{frame.functionName}</span>
                    <span className="min-w-0 truncate text-muted-foreground">
                      {`${frame.relativePath ?? frame.url}:${frame.line}`}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <p className="px-2 py-1 text-muted-foreground">
              {exited ? gt`The run has ended.` : gt`Not paused`}
            </p>
          )}
          {pause ? (
            <>
              <h3 className="px-2 pt-2 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
                {gt`Variables`}
              </h3>
              {pause.exception ? (
                <p className="px-2 font-mono text-destructive">{pause.exception}</p>
              ) : null}
              <Variables scopes={selectedScopes} />
            </>
          ) : null}
        </div>
        <div className="flex min-h-0 flex-col">
          <div
            ref={consoleRef}
            className="min-h-0 flex-1 overflow-auto px-2 py-1 font-mono whitespace-pre-wrap break-words"
            role="log"
            aria-label={gt`Debug console`}
          >
            {state?.output ?? ""}
            {evaluations.map((entry) => (
              <div key={entry.id}>
                <span className="text-muted-foreground">{`> ${entry.expression}\n`}</span>
                <span className={entry.isError ? "text-destructive" : undefined}>
                  {`${entry.value}\n`}
                </span>
              </div>
            ))}
          </div>
          <form
            className="shrink-0 border-t"
            onSubmit={(event) => {
              event.preventDefault();
              void evaluate();
            }}
          >
            <input
              className="h-8 w-full bg-transparent px-2 font-mono outline-none placeholder:text-muted-foreground disabled:opacity-64"
              value={expression}
              disabled={exited || sessionId === null}
              onChange={(event) => setExpression(event.target.value)}
              placeholder={paused ? gt`Evaluate in the selected frame` : gt`Evaluate an expression`}
              aria-label={gt`Evaluate an expression`}
              spellCheck={false}
            />
          </form>
        </div>
      </div>
    </section>
  );
}
