import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as JsDebugger from "./JsDebugger.ts";
import { JsDebuggerEvent } from "@t3tools/contracts/jsDebugger";

const layerTest = JsDebugger.layer.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(NodeServices.layer),
);

const SCRIPT = [
  "const items = [1, 2, 3];",
  "let total = 0;",
  "for (const item of items) {",
  "  total += item;",
  "}",
  'console.log("total", total);',
  "",
].join("\n");

const writeWorkspace = Effect.fn("writeWorkspace")(function* (contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-js-debugger-" });
  yield* fileSystem.writeFileString(path.join(cwd, "main.js"), contents);
  return cwd;
});

const collect = Effect.fn("collect")(function* (stream: Stream.Stream<JsDebuggerEvent, unknown>) {
  const events = yield* Queue.unbounded<JsDebuggerEvent>();
  yield* stream.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.ignore,
    Effect.forkScoped,
  );
  const seen: JsDebuggerEvent[] = [];
  const next = <Tag extends JsDebuggerEvent["_tag"]>(tag: Tag) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (event._tag === tag) return event as Extract<JsDebuggerEvent, { _tag: Tag }>;
      }
    }).pipe(Effect.timeout("20 seconds"));
  return { next, seen };
});

describe("JsDebugger", () => {
  // CI runners set FORCE_COLOR, which colors Node's console output; the debug console must stay plain.
  beforeEach(() => {
    vi.stubEnv("FORCE_COLOR", "3");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("start", () => {
    it.live("pauses at a breakpoint, inspects and evaluates, then runs to the end", () =>
      Effect.gen(function* () {
        const jsDebugger = yield* JsDebugger.JsDebugger;
        const cwd = yield* writeWorkspace(SCRIPT);
        const run = yield* collect(
          jsDebugger.start({
            runId: "run-breakpoint",
            cwd,
            relativePath: "main.js",
            breakpoints: [{ relativePath: "main.js", lines: [4] }],
          }),
        );

        const started = yield* run.next("started");
        const paused = yield* run.next("paused");
        expect(paused.frames[0]).toMatchObject({ relativePath: "main.js", line: 4 });
        const variables = paused.scopes.flatMap((scope) => scope.variables);
        expect(variables).toContainEqual({ name: "item", value: "1", type: "number" });

        const evaluated = yield* jsDebugger.control({
          sessionId: started.sessionId,
          action: { _tag: "evaluate", expression: "total + 10", frameIndex: 0 },
        });
        expect(evaluated).toEqual({ value: "10" });

        yield* jsDebugger.control({
          sessionId: started.sessionId,
          action: { _tag: "setBreakpoints", breakpoints: { relativePath: "main.js", lines: [] } },
        });
        yield* jsDebugger.control({ sessionId: started.sessionId, action: { _tag: "continue" } });

        const exited = yield* run.next("exited");
        expect(exited).toEqual({ _tag: "exited", code: 0, reason: null });
        const stdout = run.seen
          .flatMap((event) => (event._tag === "output" ? [event.text] : []))
          .join("");
        expect(stdout).toBe("total 6\n");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.live("does not rerun a run id it has already started", () =>
      Effect.gen(function* () {
        const jsDebugger = yield* JsDebugger.JsDebugger;
        const cwd = yield* writeWorkspace('console.log("once");\n');
        const input = { runId: "run-once", cwd, relativePath: "main.js", breakpoints: [] };
        const first = yield* collect(jsDebugger.start(input));
        yield* first.next("exited");

        const again = yield* collect(jsDebugger.start(input));
        expect(yield* again.next("exited")).toEqual({
          _tag: "exited",
          code: null,
          reason: "disconnected",
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.live("ends a run it cannot start with the reason", () =>
      Effect.gen(function* () {
        const jsDebugger = yield* JsDebugger.JsDebugger;
        const cwd = yield* writeWorkspace("");
        const failure = (relativePath: string, runId: string) =>
          jsDebugger.start({ runId, cwd, relativePath, breakpoints: [] }).pipe(
            Stream.runCollect,
            Effect.map((events) => Array.from(events)),
          );
        expect(yield* failure("README.md", "run-md")).toEqual([
          { _tag: "exited", code: null, reason: "unsupported_file" },
        ]);
        expect(yield* failure("../escape.js", "run-escape")).toEqual([
          { _tag: "exited", code: null, reason: "outside_workspace" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  it.live("reports a control request for an unknown session", () =>
    Effect.gen(function* () {
      const jsDebugger = yield* JsDebugger.JsDebugger;
      const error = yield* jsDebugger
        .control({ sessionId: "missing", action: { _tag: "continue" } })
        .pipe(Effect.flip);
      expect(error.reason).toBe("session_not_found");
    }).pipe(Effect.provide(layerTest)),
  );
});
