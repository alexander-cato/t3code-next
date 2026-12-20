import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const SHIM_DIR = "device/bin";
const TARGETS_DIR = "device/targets";
const STALE_RUNTIME =
  "This agent-device command is out of date because CCode moved or updated its runtime. Call device_open again for a fresh one.";

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** agent-device 0.22.0's flags that take a value, so the launcher can find the command past them. */
const VALUE_FLAGS: ReadonlyArray<string> = [
  "--activity",
  "--all",
  "--android-device-allowlist",
  "--app",
  "--app-url",
  "--appium-version",
  "--artifact",
  "--artifacts-dir",
  "--aws-app-arn",
  "--aws-device-arn",
  "--aws-interaction-mode",
  "--aws-project-arn",
  "--aws-region",
  "-b",
  "--baseline",
  "--bearer-token",
  "--bundle-url",
  "--button",
  "--capture-backend",
  "--config",
  "--count",
  "--crop-on",
  "--custom-network",
  "-d",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--daemon-server-mode",
  "--daemon-transport",
  "--delay-ms",
  "--depth",
  "--device",
  "--device-baseline",
  "--device-mode",
  "--device-orientation",
  "--dsym",
  "--duration-ms",
  "-e",
  "--env",
  "--form",
  "--fps",
  "--from",
  "--geo-location",
  "--header",
  "--hold-ms",
  "--host",
  "--image-tag",
  "--in-app",
  "--include",
  "--interval-ms",
  "--ios-simulator-device-set",
  "--ios-xctest-derived-data-path",
  "--ios-xctest-env-dir",
  "--ios-xctestrun-file",
  "--jitter-px",
  "--keyframes",
  "--kind",
  "--language",
  "--launch-args",
  "--launch-console",
  "--launch-url",
  "--lease-backend",
  "--lease-id",
  "--level",
  "--listen-host",
  "--locale",
  "--max-minutes",
  "--max-passes",
  "--max-steps",
  "--max-usd",
  "--metro-host",
  "--metro-kind",
  "--metro-port",
  "--needs",
  "--network-profile",
  "--on-error",
  "--os",
  "--os-version",
  "--out",
  "--pattern",
  "--pause-ms",
  "--pick",
  "--pixel-density",
  "--pixels",
  "--plan-digest",
  "--platform",
  "--pointer-count",
  "--port",
  "--probe-timeout-ms",
  "--project-root",
  "--provider",
  "--provider-app",
  "--provider-appium-version",
  "--provider-build",
  "--provider-custom-network",
  "--provider-device-orientation",
  "--provider-device-type",
  "--provider-geo-location",
  "--provider-language",
  "--provider-locale",
  "--provider-network-hosts",
  "--provider-network-profile",
  "--provider-os-version",
  "--provider-project",
  "--provider-session",
  "--provider-session-name",
  "--provider-timezone",
  "--proxy-base-url",
  "--public-base-url",
  "--public-origin",
  "--quality",
  "--reason",
  "--record-as",
  "--remote-config",
  "--reporter",
  "--report-junit",
  "--retention-ms",
  "--retries",
  "--run-id",
  "--runtime-file",
  "-s",
  "--scale",
  "--scope",
  "--screen-mask",
  "--search-path",
  "--serial",
  "--session",
  "--session-isolation",
  "--session-lock",
  "--settle-quiet",
  "--shard-all",
  "--shard-split",
  "--startup-timeout-ms",
  "--state-dir",
  "--status-host",
  "--steps",
  "--steps-file",
  "--surface",
  "--system",
  "--target",
  "--target-app",
  "--template",
  "--tenant",
  "--threshold",
  "--timeout",
  "--timezone",
  "--ttl-ms",
  "--udid",
  "--until",
  "--vendor",
  "--wait",
];

export interface SimulatorBinding {
  readonly generation: string;
  readonly registrationPath: string;
  readonly accessPath: string;
  readonly grant: string;
}

// Help gets no bound flags (agent-device reads --config even for help); only args before `--` are flags.
// agent-device 0.21.31 refuses some bound flags per command; connect/disconnect/auth/daemon would
// replace T3's connection; device status reads this machine's claims. It reports a sandboxed shell and a
// dropped tunnel alike, so check first, at --daemon-base-url if given, as agent-device prefers it.
const launcherSource = (
  node: string,
  entryPath: string,
  boundArgs: ReadonlyArray<string>,
  iosSimulator = false,
  simulator?: SimulatorBinding,
) =>
  `import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { connect } from "node:net";
import { createInterface } from "node:readline";
const entry = ${JSON.stringify(entryPath)};
const bound = ${JSON.stringify(boundArgs)};
const refused = new Map([["cdp", ["--platform", "--udid", "--config", "--session"]], ["connection", ["--platform", "--udid"]]]);
const managed = ["connect", "disconnect", "auth", "daemon"];
const args = process.argv.slice(2);
const end = args.indexOf("--");
const options = end < 0 ? args : args.slice(0, end);
const valued = new Set(${JSON.stringify(VALUE_FLAGS)});
let name = "";
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--") { name = args[index + 1] ?? ""; break; }
  if (!arg.startsWith("-")) { name = arg; break; }
  if (!arg.includes("=") && valued.has(arg)) index++;
}
const informational = args.length === 0 || ["help", "--help", "-h", "--version", "version"].includes(args[0]) || options.includes("--help") || options.includes("-h");
if (!informational && managed.includes(name)) {
  console.error("CCode manages this command's connection to the device, so \`" + name + "\` is not available through it.");
  process.exit(1);
}
if (!informational && name === "device") {
  console.error("\`device status\` reads this machine's device claims, not those on the device's host, so it is not available through this command. Quote the DEVICE_IN_USE error instead.");
  process.exit(1);
}
const simulator = ${JSON.stringify(simulator ?? null)};
const hasAccess = () => {
  if (!simulator) return true;
  try { return readFileSync(simulator.accessPath, "utf8") === simulator.grant; } catch { return false; }
};
if (simulator) {
  const override = options.some(arg => /^(--config|--session|--daemon-[^=]+|--remote-config|--state-dir|--udid|--platform)(=|$)/.test(arg));
  let verified = false;
  try {
    const raw = readFileSync(simulator.registrationPath);
    const file = JSON.parse(raw.toString("utf8"));
    const config = JSON.parse(readFileSync(bound[bound.indexOf("--config") + 1], "utf8"));
    verified = hasAccess() && createHash("sha256").update(raw).digest("hex") === simulator.generation &&
      config.daemonBaseUrl === "http://127.0.0.1:" + file.httpPort && config.daemonAuthToken === file.token;
  } catch {}
  if (override || refused.has(name) || !verified) {
    console.error("The test simulator requires its original session and connection. Call device_open to reconnect.");
    process.exit(1);
  }
}
const skip = refused.get(name) ?? [];
if (!informational) for (let index = 0; index + 1 < bound.length; index += 2) if (!skip.includes(bound[index]) && !options.some(arg => arg === bound[index] || arg.startsWith(bound[index] + "="))) options.push(bound[index], bound[index + 1]);
// A managed endpoint belongs to its grant-checking launcher. The compatibility
// launcher still accepts ordinary host configs, including older session commands.
const managedEndpoint = file => {
  const targets = dirname(dirname(dirname(file)));
  return basename(file).toLowerCase() === "endpoint.json" &&
    basename(targets).toLowerCase() === "targets" && basename(dirname(targets)).toLowerCase() === "device";
};
if (!simulator && options.some((arg, index) => {
  const flag = arg.split("=", 1)[0];
  if (flag !== "--config" && flag !== "--remote-config") return false;
  const file = arg === flag ? options[index + 1] : arg.slice(flag.length + 1);
  if (!file) return false;
  if (managedEndpoint(resolve(file))) return true;
  try { return managedEndpoint(realpathSync(file)); } catch { return false; }
})) {
  console.error("The test simulator requires its original session and connection. Call device_open to reconnect.");
  process.exit(1);
}
// The AX bridge can fall back to a cold XCTest runner after a failed readiness probe.
// agent-device adds 30s to open for the reply, but uses snapshot's timeout verbatim.
if (${iosSimulator} && !informational && (name === "open" || name === "snapshot") &&
    !options.some(arg => arg === "--timeout" || arg.startsWith("--timeout="))) {
  options.push("--timeout", name === "open" ? "120000" : "150000");
}
const command = end < 0 ? options : [...options, ...args.slice(end)];
const hasValue = flag => { const index = options.indexOf(flag); return options.some(arg => arg.startsWith(flag + "=") && arg.length > flag.length + 1) || (index >= 0 && !!options[index + 1] && !options[index + 1].startsWith("--")); };
if (!informational && !skip.includes("--session") && !(hasValue("--config") && hasValue("--session"))) {
  console.error("Call device_open first and run the agent-device command it returns.");
  process.exit(1);
}
if (!existsSync(entry)) {
  console.error(${JSON.stringify(STALE_RUNTIME)});
  process.exit(1);
}
const valueOf = flag => { const inline = options.find(arg => arg.startsWith(flag + "=")); if (inline) return inline.slice(flag.length + 1); const index = options.indexOf(flag); return index >= 0 ? options[index + 1] : undefined; };
const endpoint = () => { try { const url = new URL(valueOf("--daemon-base-url") ?? JSON.parse(readFileSync(valueOf("--config"), "utf8")).daemonBaseUrl); return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port ? url : undefined; } catch { return undefined; } };
const local = informational || refused.has(name) ? undefined : endpoint();
if (local) {
  const failure = await new Promise(resolve => {
    const socket = connect({ host: local.hostname.replace(/^\\[|\\]$/g, ""), port: Number(local.port) });
    socket.setTimeout(3000, () => { socket.destroy(); resolve("ETIMEDOUT"); });
    socket.once("connect", () => { socket.destroy(); resolve(undefined); });
    socket.once("error", error => resolve(error.code ?? "ERROR"));
  });
  if (failure === "EPERM" || failure === "EACCES") {
    console.error("This shell cannot reach CCode's device connection at " + local.host + " (connect " + failure + "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.");
    process.exit(1);
  }
  if (failure) {
    console.error("CCode's device connection at " + local.host + " is not reachable from this shell (connect " + failure + "). Call device_open again to reconnect; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.");
    process.exit(1);
  }
}
const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
delete env.AGENT_DEVICE_DAEMON_BASE_URL;
delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
delete env.AGENT_DEVICE_CONFIG;
// agent-device 0.21.41 classifies every read-only snapshot as "Not dispatched"
// even when the HTTP request was sent and the runner is still cleaning up.
const explainSnapshot = ${iosSimulator} && name === "snapshot" && !informational && !options.includes("--json");
if (!hasAccess()) {
  console.error("Test simulator access changed. Call device_open to reconnect.");
  process.exit(1);
}
const child = spawn(${JSON.stringify(node)}, [entry, ...command], {
  stdio: explainSnapshot ? ["inherit", "inherit", "pipe"] : "inherit", env
});
if (explainSnapshot) {
  const lines = createInterface({ input: child.stderr });
  lines.on("line", line => {
    if (line.startsWith("Error (COMMAND_FAILED): Daemon request timed out. Not dispatched.")) {
      console.error("Error (COMMAND_FAILED): Snapshot timed out. The daemon may still be processing the read-only request. Check the request log before retrying. Do not replay earlier actions.");
    } else console.error(line);
  });
}
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
`;

/** Writes a launcher into `dir` and returns the executable agents run. */
const writeLauncher = Effect.fn("AgentDeviceShim.writeLauncher")(function* (input: {
  readonly stateDir: string;
  readonly dir: string;
  readonly entryPath: string;
  readonly iosSimulator?: boolean;
  readonly boundArgs: ReadonlyArray<string>;
  readonly simulator?: SimulatorBinding | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const node = yield* resolveNodeExecutable("Device automation");
  yield* ensureDeviceDirectory(input.stateDir, input.dir);
  const launcherPath = path.join(input.dir, "agent-device-launcher.mjs");
  yield* fs.writeFileString(
    launcherPath,
    launcherSource(node, input.entryPath, input.boundArgs, input.iosSimulator, input.simulator),
  );
  if (platform === "win32") {
    const script = `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nif not exist "${node}" (echo ${STALE_RUNTIME} 1>&2 & exit /b 1)\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${node}" "${launcherPath}" %*\r\n`;
    const scriptPath = path.join(input.dir, "agent-device.cmd");
    yield* fs.writeFileString(scriptPath, script);
    return scriptPath;
  }
  const script = `#!/bin/sh\n[ -x ${quoteShell(node)} ] || { echo ${quoteShell(STALE_RUNTIME)} >&2; exit 1; }\nexport ELECTRON_RUN_AS_NODE=1\nexec ${quoteShell(node)} ${quoteShell(launcherPath)} "$@"\n`;
  const scriptPath = path.join(input.dir, "agent-device");
  yield* fs.writeFileString(scriptPath, script);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

/** The unbound launcher: every call needs the device's target flags. */
export const ensureAgentDeviceShim = Effect.fn("AgentDeviceShim.ensure")(function* (input: {
  readonly entryPath: string;
  readonly stateDir: string;
}) {
  const path = yield* Path.Path;
  const shimDir = path.join(input.stateDir, SHIM_DIR);
  yield* writeLauncher({
    stateDir: input.stateDir,
    dir: shimDir,
    entryPath: input.entryPath,
    boundArgs: [],
  });
  return shimDir;
});

/**
 * A launcher for one agent-device session with its target flags built in, so
 * agents pass none, and a shell that does not word-split a variable cannot mangle them.
 */
export const bindAgentDeviceLauncher = Effect.fn("AgentDeviceShim.bind")(function* (input: {
  readonly entryPath: string;
  readonly stateDir: string;
  readonly session: string;
  readonly simulator?: SimulatorBinding | undefined;
  readonly iosSimulator?: boolean;
  readonly targetArgs: ReadonlyArray<string>;
}) {
  const path = yield* Path.Path;
  return yield* writeLauncher({
    stateDir: input.stateDir,
    dir: path.join(
      input.stateDir,
      TARGETS_DIR,
      input.session,
      input.simulator ? input.simulator.generation + "-" + input.simulator.grant : "",
    ),
    simulator: input.simulator,
    entryPath: input.entryPath,
    boundArgs: input.targetArgs,
    iosSimulator: input.iosSimulator ?? false,
  });
});

/** A managed takeover must verify the exact prior command, even after an interrupted bind. */
export const revokeAgentDeviceLauncher = Effect.fn("AgentDeviceShim.revoke")(
  function* (stateDir: string, session: string) {
    if (!/^t3-[a-f0-9]{24}$/.test(session)) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(stateDir, TARGETS_DIR);
    const present = fs.readDirectory(directory).pipe(
      Effect.map((names) => names.includes(session)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
    );
    if (!(yield* present)) return true;
    yield* fs.remove(path.join(directory, session), { recursive: true });
    return !(yield* present);
  },
  Effect.orElseSucceed(() => false),
);

/** Removes the bound launchers of agent-device sessions not in `live`. */
export const pruneAgentDeviceLaunchers = Effect.fn("AgentDeviceShim.prune")(function* (input: {
  readonly stateDir: string;
  readonly live: ReadonlySet<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(input.stateDir, TARGETS_DIR);
  const sessions = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  yield* Effect.forEach(
    sessions.filter((session) => !input.live.has(session)),
    (session) => fs.remove(path.join(dir, session), { recursive: true, force: true }),
    { discard: true },
  ).pipe(Effect.ignore);
});

export type AgentDeviceCloseOutcome = "closed" | "no-session" | "failed" | "timed-out";

/** What a launcher's `close` did; only a failure or timeout can leave the device claimed. */
export const agentDeviceCloseOutcome = (result: {
  readonly code: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;
}): AgentDeviceCloseOutcome =>
  result.timedOut
    ? "timed-out"
    : result.code === 0
      ? "closed"
      : result.stderr.includes("SESSION_NOT_FOUND")
        ? "no-session"
        : "failed";
