import { DesktopAppStageLabelSchema, type DesktopAppStageLabel } from "@t3tools/contracts/ipc";

import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import { isDesktopForkBuild, isDesktopForkVariantBuild } from "../../forkIdentity.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

// The released fork and the local v2 build are named "<baseName> (<stage>).app" in one folder.
// A local v2 build never updates, so one made before the CCode rename keeps its old name.
const LEGACY_BUNDLE_BASE_NAMES = ["T3 Code Fork"];
const SWITCH_TARGET_STAGES: readonly DesktopAppStageLabel[] = isDesktopForkVariantBuild
  ? ["Nightly", "Beta"]
  : ["v2"];

const findSwitchTarget = Effect.fn("desktop.forkBuildSwitch.findTarget")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!isDesktopForkBuild || environment.platform !== "darwin" || !environment.isPackaged) {
    return null;
  }
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const bundleEnd = environment.appPath.indexOf(".app/Contents/");
  if (bundleEnd < 0) return null;
  const folder = path.dirname(environment.appPath.slice(0, bundleEnd + ".app".length));
  for (const stageLabel of SWITCH_TARGET_STAGES) {
    for (const baseName of [environment.branding.baseName, ...LEGACY_BUNDLE_BASE_NAMES]) {
      const bundle = path.join(folder, `${baseName} (${stageLabel}).app`);
      if (yield* fs.exists(bundle).pipe(Effect.orElseSucceed(() => false))) {
        return { stageLabel, bundle };
      }
    }
  }
  return null;
});

export const getForkBuildSwitchTarget = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_FORK_BUILD_SWITCH_TARGET_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopAppStageLabelSchema),
  handler: Effect.fn("desktop.ipc.forkBuildSwitch.getTarget")(function* () {
    return (yield* findSwitchTarget())?.stageLabel ?? null;
  }),
});

export const switchForkBuild = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SWITCH_FORK_BUILD_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.forkBuildSwitch.switch")(function* () {
    const target = yield* findSwitchTarget();
    if (!target) return;
    // Each build has its own profile and data folder, so the other one can start before this quits.
    const failure = yield* Effect.promise(() => Electron.shell.openPath(target.bundle));
    if (failure) return yield* Effect.die(new Error(failure));
    yield* (yield* ElectronApp.ElectronApp).quit;
  }),
});
