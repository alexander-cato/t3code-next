import {
  HOST_COMPUTER_USE_GRANT_PATH,
  HOST_COMPUTER_USE_UNSHARED_MINUTES,
  HostComputerUseAuditEntry,
  HostComputerUsePermissions,
  HostComputerUsePreview,
  HostComputerUseTarget,
  type HostComputerUseRegion,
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
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import { HOST_COMPUTER_USE_SESSION_CHANNEL } from "../ipc/channels.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import { openAgentSocket } from "./HostComputerUseAgent.ts";
import {
  createHostComputerUse,
  MissingPermissionError,
  type FrontAction,
  type NativeTarget,
  type ReplacedSession,
} from "./HostComputerUse.ts";
import { openWindowElements } from "./WindowElementsHelper.ts";
import { askWhileOpen, onPageGone, windowToAskIn } from "./HostComputerUsePage.ts";

/** Matches the exit code in HostComputerUse.swift. */
const MISSING_PERMISSION_EXIT = 3;
const STOP_SHORTCUT = "Command+Shift+Escape";
const Targets = Schema.Array(
  HostComputerUseTarget.mapFields((fields) => ({
    ...fields,
    launchedAt: Schema.Finite,
    icon: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^data:image\/png;base64,/), Schema.isMaxLength(32_768)),
    ),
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

// App names, window titles and thread titles can hold line breaks that would fake dialog text.
const safeLabel = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

export const make = Effect.fn("desktop.hostComputerUse.make")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const window = yield* ElectronWindow.ElectronWindow;
  const backend = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const app = yield* ElectronApp.ElectronApp;
  const { primaryBackendStopped } = yield* DesktopState.DesktopState;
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
  const followedPages = new WeakSet<Electron.WebContents>();
  let hasSession = false;

  let locked = false;
  const lockListeners = new Set<() => void>();
  yield* powerMonitor.onSimpleEvent("lock-screen", () => {
    locked = true;
    for (const listener of lockListeners) listener();
  });
  yield* powerMonitor.onSimpleEvent("unlock-screen", () => {
    locked = false;
  });

  /** Where a question is in front of the user, the main window or a chat it popped out, else null. */
  const askingWindow = async (signal: AbortSignal) => {
    const main = Option.getOrNull(await runPromise(window.main));
    if (signal.aborted || !main || main.isDestroyed()) return null;
    return windowToAskIn(main, Electron.BrowserWindow.getFocusedWindow(), (frame) =>
      Electron.webContents.fromFrame(frame),
    );
  };
  const answerTo = async (owner: Electron.BrowserWindow, options: Electron.MessageBoxOptions) =>
    (await askWhileOpen(owner, () => Electron.dialog.showMessageBox(owner, options)))?.response;
  const windowLines = (target: HostComputerUseTarget) => [
    safeLabel(target.name) + " (" + safeLabel(target.bundleId) + ")",
    safeLabel(target.title),
  ];
  /** Names every window. Several take a line each, so a long list stays readable. */
  const allWindowLines = (targets: ReadonlyArray<HostComputerUseTarget>) =>
    targets.length === 1
      ? targets.flatMap(windowLines)
      : targets.map((target) => "• " + windowLines(target).filter(Boolean).join(" – "));
  const shareQuestion = (targets: ReadonlyArray<HostComputerUseTarget>, threadTitle: string) =>
    targets.length === 1
      ? m(msg`Share this window with “${{ title: safeLabel(threadTitle) }}”?`)
      : m(
          msg`Share ${{ count: String(targets.length) }} windows with “${{ title: safeLabel(threadTitle) }}”?`,
        );
  const replacedApps = ({ names }: ReplacedSession) =>
    [...new Set(names.map(safeLabel))].join(", ");
  const chatShareTerms = (targets: ReadonlyArray<HostComputerUseTarget>) =>
    targets.length > 1
      ? m(
          msg(
            "Anyone in this chat can ask the agent to view, control, move or resize these windows and use their apps' menus. It can press buttons, adjust sliders and submit forms in the background. Finish the chat, click Stop or press Command+Shift+Escape to end sharing.",
          ),
        )
      : m(
          msg(
            "Anyone in this chat can ask the agent to view, control, move or resize this window and use app menus. It can press buttons, adjust sliders and submit forms in the background. Finish the chat, click Stop or press Command+Shift+Escape to end sharing.",
          ),
        );

  const invoke = (
    command: "permissions" | "request-permission" | "list" | "act" | "preview" | "watch",
    request: {
      permission?: keyof HostComputerUsePermissions;
      action?: FrontAction;
      target?: NativeTarget;
      focus?: boolean;
      region?: HostComputerUseRegion | undefined;
    },
    signal?: AbortSignal,
  ) =>
    new Promise<string>((resolve, reject) => {
      signal?.throwIfAborted();
      // Let a held key or mouse button unwind its matching release. A hung helper still
      // has a hard deadline, and the queue waits for the process to actually exit.
      const kind = request.action?.kind;
      const canHold = kind === "click" || kind === "drag" || kind === "key";
      const child = NodeChildProcess.execFile(
        helper,
        [command],
        {
          signal: canHold ? undefined : signal,
          timeout: command === "watch" ? 0 : canHold ? 11_000 : 10_000,
          maxBuffer: 4 * 1024 * 1024,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          if (error) {
            const reason =
              stderr.trim().slice(0, 512) ||
              (command === "act" && error.killed
                ? "The action did not finish in time, so part of it may have happened. Look before you try again."
                : "The macOS computer use helper could not run.");
            reject(
              error.code === MISSING_PERMISSION_EXIT
                ? new MissingPermissionError({ message: reason })
                : new Error(reason),
            );
          } else {
            resolve(stdout);
          }
        },
      );
      if (canHold) {
        const cancel = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]);
        const interrupt = () => {
          child.kill("SIGTERM");
          // oxlint-disable-next-line effecttsgo/global-timers -- The synchronous AX call can hang during cancellation.
          const force = setTimeout(() => child.kill("SIGKILL"), 1000);
          child.once("close", () => clearTimeout(force));
        };
        cancel.addEventListener("abort", interrupt, { once: true });
        child.once("close", () => cancel.removeEventListener("abort", interrupt));
      }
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
    async approveFocus(target, signal) {
      const owner = await askingWindow(signal);
      if (!owner) return false;
      const response = await answerTo(owner, {
        type: "question",
        buttons: [m(msg("Cancel")), m(msg("Bring to front"))],
        defaultId: 0,
        cancelId: 0,
        signal,
        message: m(msg`Bring ${{ app: safeLabel(target.name) }} to the front?`),
        detail: [
          ...windowLines(target),
          m(
            msg(
              "The agent needs the shared window in front for this action. Your keyboard input will go to that window.",
            ),
          ),
        ].join("\n"),
      });
      return response === 1 && !signal.aborted;
    },
    async approve(target, signal) {
      const owner = await askingWindow(signal);
      if (!owner) return false;
      const response = await answerTo(owner, {
        type: "warning",
        buttons: [m(msg("Cancel")), m(msg("Allow"))],
        defaultId: 0,
        cancelId: 0,
        signal,
        message: m(msg("Allow host computer use?")),
        detail: [
          ...windowLines(target),
          m(
            msg`CCode can view, control, move or resize this window, use app menus and submit forms in the background. Access ends after ${{ minutes: HOST_COMPUTER_USE_UNSHARED_MINUTES }} minutes unless you share it with a chat. Stop anytime with Command+Shift+Escape.`,
          ),
        ].join("\n"),
      });
      return response === 1;
    },
    async approveMention({ targets, threadTitle, replaces }, signal) {
      const owner = await askingWindow(signal);
      if (!owner) return "not-asked";
      const response = await answerTo(owner, {
        type: "warning",
        buttons: [
          m(msg("Cancel")),
          targets.length === 1 ? m(msg("Share window")) : m(msg("Share windows")),
        ],
        defaultId: 0,
        cancelId: 0,
        signal,
        message: shareQuestion(targets, threadTitle),
        detail: [
          ...allWindowLines(targets),
          chatShareTerms(targets),
          ...(replaces === null
            ? []
            : [
                replaces.threadTitle === null
                  ? m(msg`This ends the current session with ${{ app: replacedApps(replaces) }}.`)
                  : m(
                      msg`This stops sharing ${{ app: replacedApps(replaces) }} with “${{ title: safeLabel(replaces.threadTitle) }}”.`,
                    ),
              ]),
        ].join("\n"),
      });
      return response === 1 ? "approved" : "declined";
    },
    mentionId: () => `window_${NodeCrypto.randomUUID()}`,
    // The main window's page draws every pop-out, so it is the only page to follow.
    followPage(gone) {
      const main = Option.getOrNull(runSync(window.main));
      if (!main || main.isDestroyed() || followedPages.has(main.webContents)) return;
      followedPages.add(main.webContents);
      onPageGone(main.webContents, gone);
    },
    sessionChanged(session) {
      hasSession = session !== null;
      runFork(
        Effect.map(window.main, (main) => {
          if (Option.isSome(main) && !main.value.isDestroyed()) {
            main.value.webContents.send(HOST_COMPUTER_USE_SESSION_CHANNEL, session);
          }
        }),
      );
    },
    screenLocked: () => locked || runSync(powerMonitor.getSystemIdleState(1)) === "locked",
    onScreenLock(listener) {
      lockListeners.add(listener);
      return () => void lockListeners.delete(listener);
    },
    registerStop(stop) {
      return Electron.globalShortcut.register(STOP_SHORTCUT, stop)
        ? () => Electron.globalShortcut.unregister(STOP_SHORTCUT)
        : null;
    },
    async act(target, action, signal, focus) {
      await invoke("act", { target, action, focus }, signal);
    },
    openElements: (target, lifetime) =>
      openWindowElements(
        () => NodeChildProcess.spawn(helper, ["elements"], { stdio: "pipe" }),
        target,
        lifetime,
      ),
    async preview(target, signal, region) {
      return decodePreview(await invoke("preview", { target, region }, signal));
    },
    async approveAgent(targets, audience, signal) {
      const owner = await askingWindow(signal);
      if (!owner) return false;
      const response = await answerTo(owner, {
        type: "warning",
        buttons: [m(msg("Cancel")), m(msg("Allow agent access"))],
        defaultId: 0,
        cancelId: 0,
        signal,
        message:
          audience.kind === "thread"
            ? shareQuestion(targets, audience.title)
            : m(msg("Share this session with an agent?")),
        detail: [
          ...allWindowLines(targets),
          audience.kind === "thread"
            ? chatShareTerms(targets)
            : m(
                msg`Anyone running on this Mac with the copied instructions can control this app window for up to ${{ minutes: HOST_COMPUTER_USE_UNSHARED_MINUTES }} minutes.`,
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
    windowId: () => `w-${NodeCrypto.randomBytes(5).toString("hex")}`,
    expireAfter(milliseconds, stop) {
      const timer = runFork(Effect.sleep(milliseconds).pipe(Effect.andThen(Effect.sync(stop))));
      return () => timer.interruptUnsafe();
    },
  });
  // A permission can be removed in System Settings while the agent is idle. Reading the state ends
  // the session then, so restoring the permission later does not bring the share back.
  yield* app.on("browser-window-focus", () => {
    if (hasSession) void service.getState().catch(() => undefined);
  });
  // A grant left by a crash names a socket that no longer exists; clear it before any session.
  yield* Effect.promise(() => clearGrant().catch(() => undefined));
  // Only that server knows when the chat is finished, so no share outlives it.
  yield* Stream.fromPubSub(primaryBackendStopped).pipe(
    Stream.runForEach(() => Effect.promise(() => service.stop().catch(() => undefined))),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => service.stop().catch(() => undefined)));
  return service;
});
