import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as OrchestratorContext from "./OrchestratorContext.ts";

const folders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orchestrator-context-" });
  return { fs, path, root: path.join(parent, "context"), outside: path.join(parent, "outside") };
});

it.effect("a save from an out-of-date copy is refused", () =>
  Effect.gen(function* () {
    const { root } = yield* folders;
    const save = (text: string | null, expectedVersion: string | null) =>
      OrchestratorContext.writeFile(root, { path: "workflows/test.md", text, expectedVersion });

    const { version } = yield* save("Run the tests.", null);
    yield* save("Run the linter.", version);
    expect((yield* Effect.flip(save("Stale", version))).message).toContain("changed since");
    expect((yield* Effect.flip(save("New file", null))).message).toContain("changed since");

    const saved = yield* OrchestratorContext.readFile(root, "workflows/test.md");
    expect(saved.text).toBe("Run the linter.");
    yield* save(null, saved.version);
    expect(yield* OrchestratorContext.listFiles(root)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("nothing outside the folder can be listed, read or written", () =>
  Effect.gen(function* () {
    const { fs, path, root, outside } = yield* folders;
    yield* fs.makeDirectory(root);
    yield* fs.makeDirectory(outside);
    yield* fs.writeFileString(path.join(outside, "secret.md"), "secret");
    yield* fs.symlink(outside, path.join(root, "linked"));
    yield* fs.symlink(path.join(outside, "secret.md"), path.join(root, "linked.md"));
    yield* fs.writeFileString(path.join(root, "notes.md"), "notes");

    expect((yield* OrchestratorContext.listFiles(root)).map((file) => file.path)).toEqual([
      "notes.md",
    ]);
    for (const escape of [
      "../outside/secret.md",
      "linked/secret.md",
      "linked.md",
      "workflows/../../outside/secret.md",
      path.join(outside, "secret.md"),
      "..\\outside\\secret.md",
      ".hidden",
      "",
    ]) {
      yield* Effect.flip(OrchestratorContext.readFile(root, escape));
      yield* Effect.flip(
        OrchestratorContext.writeFile(root, { path: escape, text: "x", expectedVersion: null }),
      );
    }
    expect(yield* fs.readFileString(path.join(outside, "secret.md"))).toBe("secret");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a long preferences.md keeps whole lines and reports the ones left out", () =>
  Effect.gen(function* () {
    const { fs, path, root } = yield* folders;
    expect(OrchestratorContext.fitPreferences("- one\n- two\n", 11)).toEqual({
      text: "- one\n- two",
      unsentLines: 0,
    });
    expect(OrchestratorContext.fitPreferences("- one\n- two\n\n- three\n- four", 12)).toEqual({
      text: "- one\n- two",
      unsentLines: 2,
    });
    expect(OrchestratorContext.fitPreferences("- one\n- two", 10)).toEqual({
      text: "- one",
      unsentLines: 1,
    });
    expect(OrchestratorContext.fitPreferences("- one\r\n- two", 5)).toEqual({
      text: "- one",
      unsentLines: 1,
    });
    expect(OrchestratorContext.fitPreferences("a line longer than the limit", 10)).toEqual({
      text: "",
      unsentLines: 1,
    });

    const rule = `- ${"x".repeat(98)}`;
    yield* fs.makeDirectory(path.join(root, "library"), { recursive: true });
    yield* fs.writeFileString(
      path.join(root, "preferences.md"),
      Array.from({ length: 203 }, () => rule).join("\n"),
    );
    yield* fs.writeFileString(path.join(root, "library", "preferences.md"), rule.repeat(300));
    yield* fs.writeFileString(path.join(root, "notes.md"), rule.repeat(300));
    expect(yield* OrchestratorContext.readPreferences(path.join(root, "library"))).toMatchObject({
      unsentLines: 1,
      unsent: null,
    });
    expect(yield* OrchestratorContext.readPreferences(path.join(root, "workflows"))).toBeNull();
    expect(
      (yield* OrchestratorContext.listFiles(root)).map((file) => [file.path, file.unsentLines]),
    ).toEqual([
      ["notes.md", undefined],
      ["preferences.md", 5],
      ["library/preferences.md", undefined],
    ]);

    // Over the size the folder reads at all: the turn and the list must say so, not go quiet.
    yield* fs.writeFileString(path.join(root, "preferences.md"), "x".repeat(1_048_577));
    expect(yield* OrchestratorContext.readPreferences(root)).toMatchObject({ unsent: "tooLarge" });
    expect((yield* OrchestratorContext.listFiles(root))[1]).toMatchObject({ unsent: "tooLarge" });
    yield* fs.writeFileString(path.join(root, "preferences.md"), "not\0text");
    expect((yield* OrchestratorContext.listFiles(root))[1]).toMatchObject({ unsent: "notText" });
    yield* fs.remove(path.join(root, "preferences.md"));
    yield* fs.makeDirectory(path.join(root, "preferences.md"));
    expect(yield* OrchestratorContext.readPreferences(root)).toMatchObject({
      unsent: "unreadable",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
