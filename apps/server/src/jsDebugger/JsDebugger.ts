import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { type CdpConnection, openCdpConnection } from "./cdpConnection.ts";
import {
  breakpointUrlRegex,
  type CdpCallFrame,
  type CdpPropertyDescriptor,
  type CdpRemoteObject,
  absolutePathForScriptUrl,
  formatRemoteObject,
  inspectableScopes,
  inspectorUrlFromLine,
  isInspectorNoise,
  toFrame,
  toVariables,
  workspaceRelativePath,
} from "./jsDebuggerProtocol.ts";
import {
  isJsDebuggerScriptPath,
  type JsDebuggerBreakpoints,
  type JsDebuggerControlInput,
  type JsDebuggerControlResult,
  JsDebuggerError,
  type JsDebuggerEvent,
  type JsDebuggerScope,
  type JsDebuggerStartInput,
} from "@t3tools/contracts/jsDebugger";

const INSPECTOR_TIMEOUT = Duration.seconds(10);
const MAX_REMEMBERED_RUNS = 500;

interface DebugSession {
  readonly connection: CdpConnection;
  readonly workspaceRoot: string;
  readonly stop: Effect.Effect<void>;
  readonly breakpointIds: Map<string, ReadonlyArray<string>>;
  pausedFrames: ReadonlyArray<CdpCallFrame> | null;
}

interface CdpEvent {
  readonly method: string;
  readonly params: unknown;
}

interface PausedParams {
  readonly callFrames: ReadonlyArray<CdpCallFrame>;
  readonly reason: string;
  readonly data?: CdpRemoteObject;
  readonly hitBreakpoints?: ReadonlyArray<string>;
}

interface EvaluateResult {
  readonly result?: CdpRemoteObject;
  readonly exceptionDetails?: { readonly text?: string; readonly exception?: CdpRemoteObject };
}

export class JsDebugger extends Context.Service<
  JsDebugger,
  {
    /** Runs a workspace script under Node's inspector; ending the stream stops the script. */
    readonly start: (
      input: JsDebuggerStartInput,
    ) => Stream.Stream<JsDebuggerEvent, JsDebuggerError>;
    readonly control: (
      input: JsDebuggerControlInput,
    ) => Effect.Effect<JsDebuggerControlResult, JsDebuggerError>;
  }
>()("t3/jsDebugger/JsDebugger") {}

const send = (connection: CdpConnection, method: string, params?: Record<string, unknown>) =>
  Effect.tryPromise({
    try: () => connection.send(method, params),
    catch: (cause) => new JsDebuggerError({ reason: "protocol_error", cause }),
  });

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  // The debug console shows plain text, so a host's FORCE_COLOR must not color script output.
  const { FORCE_COLOR: _forceColor, ...hostEnvironment } = yield* HostProcess.Environment;
  const scriptEnvironment = { ...hostEnvironment, NO_COLOR: "1", NODE_DISABLE_COLORS: "1" };
  const sessions = new Map<string, DebugSession>();
  // A resubscribe after a dropped connection must not run the script a second time.
  const usedRunIds = new Set<string>();

  const rememberRun = (runId: string) => {
    usedRunIds.add(runId);
    if (usedRunIds.size <= MAX_REMEMBERED_RUNS) return;
    const oldest = usedRunIds.values().next().value;
    if (oldest !== undefined) usedRunIds.delete(oldest);
  };

  const relativePathForUrl = (workspaceRoot: string) => (url: string) => {
    const absolutePath = absolutePathForScriptUrl(url, path.sep);
    return absolutePath === null
      ? null
      : workspaceRelativePath(workspaceRoot, absolutePath, path.sep);
  };

  const resolveScript = (workspaceRoot: string, relativePath: string) =>
    workspacePaths
      .resolveRelativePathWithinRoot({ workspaceRoot, relativePath })
      .pipe(
        Effect.mapError((cause) => new JsDebuggerError({ reason: "outside_workspace", cause })),
      );

  // Scope reads run per pause and per frame selection inside the pause's span.
  const loadScopes = Effect.fnUntraced(function* (connection: CdpConnection, frame: CdpCallFrame) {
    const scopes: JsDebuggerScope[] = [];
    for (const scope of inspectableScopes(frame.scopeChain)) {
      const properties = yield* send(connection, "Runtime.getProperties", {
        objectId: scope.object.objectId,
        ownProperties: true,
        generatePreview: false,
      }).pipe(
        Effect.map(
          (result) =>
            (result as { readonly result?: ReadonlyArray<CdpPropertyDescriptor> }).result ?? [],
        ),
        Effect.orElseSucceed((): ReadonlyArray<CdpPropertyDescriptor> => []),
      );
      scopes.push({ type: scope.type, variables: toVariables(properties) });
    }
    return scopes;
  });

  const setBreakpoints = Effect.fn("JsDebugger.setBreakpoints")(function* (
    session: DebugSession,
    breakpoints: JsDebuggerBreakpoints,
  ) {
    const target = yield* resolveScript(session.workspaceRoot, breakpoints.relativePath);
    for (const breakpointId of session.breakpointIds.get(target.relativePath) ?? []) {
      yield* send(session.connection, "Debugger.removeBreakpoint", { breakpointId }).pipe(
        Effect.ignore,
      );
    }
    const fileUrl = yield* path.toFileUrl(target.absolutePath).pipe(
      Effect.map((url) => url.href),
      Effect.orElseSucceed(() => `file://${target.absolutePath}`),
    );
    const urlRegex = breakpointUrlRegex(target.absolutePath, fileUrl);
    const ids: string[] = [];
    // The inspector rejects a second breakpoint at a location it already holds.
    for (const line of new Set(breakpoints.lines)) {
      const result = yield* send(session.connection, "Debugger.setBreakpointByUrl", {
        lineNumber: line - 1,
        urlRegex,
      });
      const breakpointId = (result as { readonly breakpointId?: string }).breakpointId;
      if (breakpointId) ids.push(breakpointId);
    }
    session.breakpointIds.set(target.relativePath, ids);
  });

  const start: JsDebugger["Service"]["start"] = (input) =>
    Stream.callback<JsDebuggerEvent, JsDebuggerError>((queue) =>
      Effect.gen(function* () {
        const emit = (event: JsDebuggerEvent) => {
          Queue.offerUnsafe(queue, event);
        };
        if (usedRunIds.has(input.runId)) {
          emit({ _tag: "exited", code: null, reason: "disconnected" });
          Queue.endUnsafe(queue);
          return;
        }
        rememberRun(input.runId);
        if (!isJsDebuggerScriptPath(input.relativePath)) {
          return yield* new JsDebuggerError({ reason: "unsupported_file" });
        }
        const normalizedRoot = yield* workspacePaths
          .normalizeWorkspaceRoot(input.cwd)
          .pipe(
            Effect.mapError((cause) => new JsDebuggerError({ reason: "outside_workspace", cause })),
          );
        // Node reports scripts by real path, so breakpoints and frames resolve against the real root.
        const workspaceRoot = yield* fileSystem
          .realPath(normalizedRoot)
          .pipe(Effect.orElseSucceed(() => normalizedRoot));
        const script = yield* resolveScript(workspaceRoot, input.relativePath);

        const child = yield* spawner
          .spawn(
            ChildProcess.make("node", ["--inspect-brk=127.0.0.1:0", script.absolutePath], {
              cwd: workspaceRoot,
              env: scriptEnvironment,
              detached: false,
              shell: false,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            }),
          )
          .pipe(Effect.mapError((cause) => new JsDebuggerError({ reason: "spawn_failed", cause })));

        const inspectorUrl = yield* Deferred.make<string, JsDebuggerError>();
        const stdout = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((text) =>
            Effect.sync(() => emit({ _tag: "output", stream: "stdout", text })),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
        const stderr = yield* child.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => {
            const url = inspectorUrlFromLine(line);
            if (url !== null) return Deferred.succeed(inspectorUrl, url);
            if (isInspectorNoise(line)) return Effect.void;
            return Effect.sync(() => emit({ _tag: "output", stream: "stderr", text: `${line}\n` }));
          }),
          Effect.ignore,
          Effect.forkScoped,
        );
        yield* Effect.gen(function* () {
          yield* Fiber.join(stdout);
          yield* Fiber.join(stderr);
          const code = yield* child.exitCode.pipe(Effect.option);
          yield* Deferred.fail(inspectorUrl, new JsDebuggerError({ reason: "spawn_failed" }));
          emit({
            _tag: "exited",
            code: Option.match(code, { onNone: () => null, onSome: Number }),
            reason: null,
          });
          Queue.endUnsafe(queue);
        }).pipe(Effect.forkScoped);

        const url = yield* Deferred.await(inspectorUrl).pipe(
          Effect.timeoutOption(INSPECTOR_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new JsDebuggerError({ reason: "inspector_unavailable" })),
              onSome: Effect.succeed,
            }),
          ),
        );

        const cdpEvents = yield* Queue.unbounded<CdpEvent>();
        const connection = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              openCdpConnection(url, {
                onEvent: (method, params) => {
                  Queue.offerUnsafe(cdpEvents, { method, params });
                },
                onClose: () => {},
              }),
            catch: (cause) => new JsDebuggerError({ reason: "inspector_unavailable", cause }),
          }),
          (connection) => Effect.sync(() => connection.close()),
        );
        const session: DebugSession = {
          connection,
          workspaceRoot,
          stop: child.kill({ forceKillAfter: Duration.seconds(2) }).pipe(Effect.ignore),
          breakpointIds: new Map(),
          pausedFrames: null,
        };
        sessions.set(input.runId, session);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (sessions.get(input.runId) === session) sessions.delete(input.runId);
          }),
        );

        const frameRelativePath = relativePathForUrl(workspaceRoot);
        const scriptUrls = new Map<string, string>();
        let startupPauseHandled = false;
        // Every inspector event of a run shares the run's span.
        const handleEvent = Effect.fnUntraced(function* ({ method, params }: CdpEvent) {
          if (method === "Debugger.scriptParsed") {
            const script = params as { readonly scriptId: string; readonly url: string };
            if (script.url) scriptUrls.set(script.scriptId, script.url);
            return;
          }
          if (method === "Debugger.paused") {
            const paused = params as PausedParams;
            // --inspect-brk stops before the first statement; the user asked to run, not to step.
            if (!startupPauseHandled) {
              startupPauseHandled = true;
              if ((paused.hitBreakpoints?.length ?? 0) === 0) {
                yield* send(connection, "Debugger.resume").pipe(Effect.ignore);
                return;
              }
            }
            session.pausedFrames = paused.callFrames;
            const top = paused.callFrames[0];
            const scopes = top ? yield* loadScopes(connection, top) : [];
            emit({
              _tag: "paused",
              reason: paused.reason,
              frames: paused.callFrames.map((frame) =>
                toFrame(frame, scriptUrls, frameRelativePath),
              ),
              scopes,
              exception:
                paused.reason === "exception" || paused.reason === "promiseRejection"
                  ? formatRemoteObject(paused.data)
                  : null,
            });
            return;
          }
          if (method === "Debugger.resumed") {
            session.pausedFrames = null;
            emit({ _tag: "resumed" });
            return;
          }
          // Node holds the process open for an attached debugger once the script finishes.
          if (method === "Runtime.executionContextDestroyed") connection.close();
        });
        yield* Stream.fromQueue(cdpEvents).pipe(
          Stream.runForEach(handleEvent),
          Effect.ignore,
          Effect.forkScoped,
        );

        yield* send(connection, "Runtime.enable");
        yield* send(connection, "Debugger.enable");
        yield* send(connection, "Debugger.setPauseOnExceptions", { state: "uncaught" });
        for (const breakpoints of input.breakpoints) {
          yield* setBreakpoints(session, breakpoints);
        }
        emit({ _tag: "started", sessionId: input.runId, pid: Number(child.pid) });
        yield* send(connection, "Runtime.runIfWaitingForDebugger");
      }).pipe(
        // Subscriptions retry failures, and a retry must not rerun the script, so a run that
        // cannot start ends with its reason instead.
        Effect.catchTags({
          JsDebuggerError: (error) =>
            Effect.sync(() => {
              Queue.offerUnsafe(queue, { _tag: "exited", code: null, reason: error.reason });
              Queue.endUnsafe(queue);
            }),
        }),
      ),
    );

  const pausedFrame = (session: DebugSession, frameIndex: number) => {
    const frame = session.pausedFrames?.[frameIndex];
    return frame === undefined
      ? Effect.fail(new JsDebuggerError({ reason: "not_paused" }))
      : Effect.succeed(frame);
  };

  const control: JsDebugger["Service"]["control"] = Effect.fn("JsDebugger.control")(
    function* (input) {
      const session = sessions.get(input.sessionId);
      if (!session) return yield* new JsDebuggerError({ reason: "session_not_found" });
      const { action } = input;
      switch (action._tag) {
        case "continue":
          yield* send(session.connection, "Debugger.resume");
          return {};
        case "pause":
          yield* send(session.connection, "Debugger.pause");
          return {};
        case "stepOver":
        case "stepInto":
        case "stepOut":
          yield* send(session.connection, `Debugger.${action._tag}`);
          return {};
        case "stop":
          yield* session.stop;
          return {};
        case "setBreakpoints":
          yield* setBreakpoints(session, action.breakpoints);
          return {};
        case "scopes": {
          const frame = yield* pausedFrame(session, action.frameIndex);
          return { scopes: yield* loadScopes(session.connection, frame) };
        }
        case "evaluate": {
          const frame =
            action.frameIndex === null ? null : yield* pausedFrame(session, action.frameIndex);
          const evaluation =
            frame === null
              ? send(session.connection, "Runtime.evaluate", {
                  expression: action.expression,
                  replMode: true,
                })
              : send(session.connection, "Debugger.evaluateOnCallFrame", {
                  callFrameId: frame.callFrameId,
                  expression: action.expression,
                });
          const result = (yield* evaluation) as EvaluateResult;
          if (result.exceptionDetails) {
            return {
              value: result.exceptionDetails.exception
                ? formatRemoteObject(result.exceptionDetails.exception)
                : (result.exceptionDetails.text ?? "Error"),
              isError: true,
            };
          }
          return { value: formatRemoteObject(result.result) };
        }
      }
    },
  );

  return JsDebugger.of({ start, control });
});

export const layer = Layer.effect(JsDebugger, make);
