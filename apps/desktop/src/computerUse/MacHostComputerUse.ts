import {
  HOST_COMPUTER_USE_GRANT_PATH,
  HostComputerUseAuditEntry,
  HostComputerUsePermissions,
  HostComputerUsePreview,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";

// oxlint-disable effecttsgo/node-builtin-import -- Bounded native subprocess output and fsync on a no-follow audit descriptor.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Electron from "electron";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import { openAgentSocket } from "./HostComputerUseAgent.ts";
import { createHostComputerUse } from "./HostComputerUse.ts";

const STOP_SHORTCUT = "Command+Shift+Escape";
const Targets = Schema.Array(
  HostComputerUseTarget.mapFields((fields) => ({
    ...fields,
    launchedAt: Schema.Finite,
  })),
);
const decodeAuditEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(HostComputerUseAuditEntry),
);

const readAudit = async (path: string) => {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return [];
  try {
    const { size } = await file.stat();
    const position = Math.max(0, size - 64 * 1024);
    const buffer = Buffer.alloc(size - position);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    const lines = buffer.toString("utf8", 0, bytesRead).trimEnd().split("\n");
    if (position > 0) lines.shift();
    return lines
      .slice(-100)
      .reverse()
      .flatMap((line) => Option.toArray(decodeAuditEntry(line)));
  } finally {
    await file.close();
  }
};

const decodePermissions = Schema.decodeSync(Schema.fromJsonString(HostComputerUsePermissions));
const decodeTargets = Schema.decodeSync(Schema.fromJsonString(Targets));
const decodePreview = Schema.decodeSync(Schema.fromJsonString(HostComputerUsePreview));

const safeLabel = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

export const make = Effect.fn("desktop.hostComputerUse.make")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const window = yield* ElectronWindow.ElectronWindow;
  const backend = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);
  const runSync = Effect.runSyncWith(context);
  const { join, dirname } = environment.path;
  const helper = environment.isPackaged
    ? join(environment.resourcesPath, "host-computer-use", "t3-host-computer-use")
    : join(
        environment.rootDir,
        "native",
        "host-computer-use",
        "build",
        environment.processArch,
        "t3-host-computer-use",
      );
  const auditPath = join(environment.stateDir, "host-computer-use", "audit.jsonl");
  const grantPath = join(environment.stateDir, HOST_COMPUTER_USE_GRANT_PATH);
  // A fixed name, so a copy left by a crash is always found and removed.
  const stagedGrantPath = grantPath + ".staged";
  const clearGrant = async () => {
    await NodeFSP.rm(stagedGrantPath, { force: true });
    await NodeFSP.rm(grantPath, { force: true });
  };
  const [kernelMajor = 0, kernelMinor = 0] = NodeOS.release().split(".").map(Number);
  const available =
    environment.platform === "darwin" &&
    (kernelMajor > 23 || (kernelMajor === 23 && kernelMinor >= 2)) &&
    (yield* Effect.promise(() =>
      NodeFSP.access(helper, NodeFS.constants.X_OK).then(
        () => true,
        () => false,
      ),
    ));
  let approvalOwner: Electron.BrowserWindow | null = null;

  const invoke = (
    command: "permissions" | "request-permission" | "list" | "act" | "preview" | "watch",
    request: object,
    signal?: AbortSignal,
  ) =>
    new Promise<string>((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        helper,
        [command],
        {
          signal,
          timeout: command === "watch" ? 0 : 10_000,
          maxBuffer: 4 * 1024 * 1024,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(
              new Error(
                stderr.trim().slice(0, 512) || "The macOS computer use helper could not run.",
              ),
            );
          } else {
            resolve(stdout);
          }
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(JSON.stringify(request));
    });

  const service = createHostComputerUse({
    available,
    async permissions() {
      if (available) {
        try {
          return decodePermissions(await invoke("permissions", {}));
        } catch {
          // Missing or incompatible helpers cannot authorize access.
        }
      }
      return { accessibility: false, screenRecording: false };
    },
    async listTargets() {
      return decodeTargets(await invoke("list", {}));
    },
    async approve(target, signal) {
      const owner = Option.getOrNull(await runPromise(window.main));
      if (!owner || !owner.isFocused() || !owner.isVisible() || signal.aborted) return false;
      const { response } = await Electron.dialog.showMessageBox(owner, {
        type: "warning",
        buttons: [m(msg("Cancel")), m(msg("Allow for 5 minutes"))],
        defaultId: 0,
        cancelId: 0,
        signal,
        message: m(msg("Allow host computer use?")),
        detail: [
          safeLabel(target.name) + " (" + safeLabel(target.bundleId) + ")",
          safeLabel(target.title),
          m(
            msg(
              "CCode can see and interact with this app window and use the app’s menus for 5 minutes. Press Command+Shift+Escape at any time to stop.",
            ),
          ),
        ].join("\n"),
      });
      approvalOwner = response === 1 && !owner.isDestroyed() ? owner : null;
      return approvalOwner !== null;
    },
    registerStop(stop) {
      const owner = approvalOwner;
      approvalOwner = null;
      if (!owner || owner.isDestroyed() || !Electron.globalShortcut.register(STOP_SHORTCUT, stop)) {
        return null;
      }
      const contents = owner.webContents;
      contents.once("render-process-gone", stop);
      contents.once("destroyed", stop);
      contents.once("will-navigate", stop);
      return () => {
        Electron.globalShortcut.unregister(STOP_SHORTCUT);
        contents.removeListener("render-process-gone", stop);
        contents.removeListener("destroyed", stop);
        contents.removeListener("will-navigate", stop);
      };
    },
    async act(target, action, signal, focus) {
      await invoke("act", { target, action, focus }, signal);
    },
    async preview(target, signal) {
      return decodePreview(await invoke("preview", { target }, signal));
    },
    async approveAgent(target, audience, signal) {
      const owner = Option.getOrNull(await runPromise(window.main));
      if (!owner || !owner.isFocused() || !owner.isVisible() || signal.aborted) return false;
      const { response } = await Electron.dialog.showMessageBox(owner, {
        type: "warning",
        buttons: [m(msg("Cancel")), m(msg("Allow agent access"))],
        defaultId: 0,
        cancelId: 0,
        signal,
        message:
          audience.kind === "thread"
            ? m(
                msg`Share this session with the agent in “${{ title: safeLabel(audience.title) }}”?`,
              )
            : m(msg("Share this session with an agent?")),
        detail: [
          safeLabel(target.name) + " (" + safeLabel(target.bundleId) + ")",
          audience.kind === "thread"
            ? m(
                msg(
                  "The agent in this thread can see this app window and click, type and use its menus until this session ends.",
                ),
              )
            : m(
                msg(
                  "Anyone running on this Mac with the copied instructions can control this app window until this session ends.",
                ),
              ),
        ].join("\n"),
      });
      return response === 1 && !signal.aborted;
    },
    openAgentSocket,
    sealGrant: (grant) => runPromise(backend.sealComputerUseGrant(grant)),
    async windowClosed(target, signal) {
      await invoke("watch", { target }, signal);
    },
    async writeGrant(sealed) {
      if (sealed === null) {
        await clearGrant();
        return;
      }
      await NodeFSP.mkdir(dirname(grantPath), { recursive: true, mode: 0o700 });
      // Write beside the grant and rename, so the server never reads half a file.
      await NodeFSP.rm(stagedGrantPath, { force: true });
      try {
        await NodeFSP.writeFile(stagedGrantPath, sealed, { mode: 0o600, flag: "wx" });
        await NodeFSP.rename(stagedGrantPath, grantPath);
      } catch (error) {
        await clearGrant().catch(() => undefined);
        throw error;
      }
    },
    sleep: (milliseconds) => runPromise(Effect.sleep(milliseconds)),
    async appendAudit(entry) {
      await NodeFSP.mkdir(dirname(auditPath), { recursive: true, mode: 0o700 });
      const file = await NodeFSP.open(
        auditPath,
        NodeFS.constants.O_WRONLY |
          NodeFS.constants.O_APPEND |
          NodeFS.constants.O_CREAT |
          NodeFS.constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(JSON.stringify(entry) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
    },
    readAudit: () => readAudit(auditPath),
    async openPermissions(permission) {
      const owner = Option.getOrNull(await runPromise(window.main));
      if (!available || !owner?.isFocused()) return;
      await invoke("request-permission", { permission }).catch(() => undefined);
      const pane = permission === "accessibility" ? permission : "screen-recording";
      await Electron.shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[pane]);
    },
    now: () => runSync(Clock.currentTimeMillis),
    id: NodeCrypto.randomUUID,
    expireAfter(milliseconds, stop) {
      const timer = runFork(Effect.sleep(milliseconds).pipe(Effect.andThen(Effect.sync(stop))));
      return () => timer.interruptUnsafe();
    },
  });
  // A grant left by a crash names a socket that no longer exists; clear it before any session.
  yield* Effect.promise(() => clearGrant().catch(() => undefined));
  yield* Effect.addFinalizer(() => Effect.promise(() => service.stop().catch(() => undefined)));
  return service;
});
