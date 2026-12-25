import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { ServerSettingsError } from "@t3tools/contracts/settings";

export const simulatorAccessPath = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "test-simulators", "launcher-access");

// Both settings writers and command issuance use the settings semaphore. Clearing
// the grant must not depend on the daemon stopping or on a running device service.
export const withdrawSimulatorAccess = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) => {
  const file = simulatorAccessPath(path, stateDir);
  return Effect.gen(function* () {
    const removed = yield* fs.remove(file).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
    );
    if (!removed) return;
    const parent = yield* fs.open(path.dirname(file), { flag: "r" });
    yield* parent.sync;
  }).pipe(
    Effect.scoped,
    Effect.mapError(
      (cause) => new ServerSettingsError({ settingsPath: file, operation: "write-file", cause }),
    ),
  );
};
