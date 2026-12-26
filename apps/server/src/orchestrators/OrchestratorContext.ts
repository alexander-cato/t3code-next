// oxlint-disable effecttsgo/node-builtin-import -- Content digests are computed synchronously.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS,
  OrchestratorError,
  type OrchestratorContextFile,
  type OrchestratorFileContent,
} from "@t3tools/contracts/orchestrators";

const MAX_FILES = 500;
const MAX_FILE_BYTES = ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS * 4;

export const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const orNull = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.orElseSucceed(() => null));

/** Agents write here freely, so links are skipped: they could point anywhere on the machine. */
export const listFiles = Effect.fn("OrchestratorContext.listFiles")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: OrchestratorContextFile[] = [];
  const folders = [""];
  for (let folder = folders.shift(); folder !== undefined; folder = folders.shift()) {
    const names = (yield* orNull(fs.readDirectory(path.join(root, folder)))) ?? [];
    for (const name of names.toSorted()) {
      if (files.length >= MAX_FILES) return files;
      if (name.startsWith(".")) continue;
      const relative = folder === "" ? name : `${folder}/${name}`;
      const info = yield* orNull(fs.lstat(path.join(root, relative)));
      if (info?.type === "Directory") folders.push(relative);
      if (info?.type !== "File") continue;
      files.push({
        path: relative,
        size: Number(info.size),
        updatedAt: DateTime.formatIso(
          Option.match(info.mtime, {
            onNone: () => DateTime.makeUnsafe(0),
            onSome: DateTime.fromDateUnsafe,
          }),
        ),
      });
    }
  }
  return files;
});

/** The file's absolute path, refusing anything that leaves the folder, by name or by link. */
const resolve = Effect.fn("OrchestratorContext.resolve")(function* (
  root: string,
  relative: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const segments = relative.split("/");
  if (
    segments.some((segment) => segment === "" || segment.startsWith(".")) ||
    /[\\:\0]/.test(relative)
  ) {
    return yield* new OrchestratorError({
      message: "Use a file name inside the context folder, such as workflows/testing.md.",
    });
  }
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const info = yield* orNull(fs.lstat(current));
    if (info === null) break;
    if (info.type !== (index === segments.length - 1 ? "File" : "Directory")) {
      return yield* new OrchestratorError({ message: `${relative} is not a file.` });
    }
  }
  return path.join(root, ...segments);
});

const read = Effect.fn("OrchestratorContext.read")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return null;
  if (Number((yield* fs.stat(file)).size) > MAX_FILE_BYTES) {
    return yield* new OrchestratorError({ message: "This file is too large to open here." });
  }
  const text = yield* fs.readFileString(file);
  if (text.includes("\0")) {
    return yield* new OrchestratorError({ message: "This file is not text." });
  }
  return { text, version: digest(text) } satisfies OrchestratorFileContent;
});

export const readFile = Effect.fn("OrchestratorContext.readFile")(function* (
  root: string,
  relative: string,
) {
  const content = yield* read(yield* resolve(root, relative));
  if (content === null) {
    return yield* new OrchestratorError({ message: "This file no longer exists." });
  }
  return content;
});

export const writeFile = Effect.fn("OrchestratorContext.writeFile")(function* (
  root: string,
  change: {
    readonly path: string;
    readonly text: string | null;
    readonly expectedVersion: string | null;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* resolve(root, change.path);
  if (((yield* read(file))?.version ?? null) !== change.expectedVersion) {
    return yield* new OrchestratorError({
      message: "This file changed since you opened it. Reload it before saving.",
    });
  }
  if (change.text === null) {
    yield* fs.remove(file, { force: true });
    return { version: null };
  }
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, change.text);
  return { version: digest(change.text) };
});
