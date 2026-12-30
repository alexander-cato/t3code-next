import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
const {
  entry,
  bound,
  valueFlags,
  staleRuntime,
  node,
  platform,
  iosSimulator,
  simulator,
  crashReports,
} = __options__;
const refused = new Map([
  ["cdp", ["--platform", "--udid", "--config", "--session"]],
  ["connection", ["--platform", "--udid"]],
]);
const managed = ["connect", "disconnect", "auth", "daemon"];
const args = process.argv.slice(2);
const end = args.indexOf("--");
const options = end < 0 ? args : args.slice(0, end);
const valued = new Set(valueFlags);
let name = "";
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--") {
    name = args[index + 1] ?? "";
    break;
  }
  if (!arg.startsWith("-")) {
    name = arg;
    break;
  }
  if (!arg.includes("=") && valued.has(arg)) index++;
}
const informational =
  args.length === 0 ||
  ["help", "--help", "-h", "--version", "version"].includes(args[0]) ||
  options.includes("--help") ||
  options.includes("-h");
if (!informational && managed.includes(name)) {
  console.error(
    "CCode manages this command's connection to the device, so `" +
      name +
      "` is not available through it.",
  );
  process.exit(1);
}
if (!informational && name === "device") {
  console.error(
    "`device status` reads this machine's device claims, not those on the device's host, so it is not available through this command. Quote the DEVICE_IN_USE error instead.",
  );
  process.exit(1);
}
const hasAccess = () => {
  if (!simulator) return true;
  try {
    return NodeFS.readFileSync(simulator.accessPath, "utf8") === simulator.grant;
  } catch {
    return false;
  }
};
if (simulator) {
  const override = options.some((arg) =>
    /^(--config|--session|--daemon-[^=]+|--remote-config|--state-dir|--udid|--platform)(=|$)/.test(
      arg,
    ),
  );
  let verified = false;
  try {
    const raw = NodeFS.readFileSync(simulator.registrationPath);
    const file = JSON.parse(raw.toString("utf8"));
    const config = JSON.parse(NodeFS.readFileSync(bound[bound.indexOf("--config") + 1], "utf8"));
    verified =
      hasAccess() &&
      NodeCrypto.createHash("sha256").update(raw).digest("hex") === simulator.generation &&
      config.daemonBaseUrl === "http://127.0.0.1:" + file.httpPort &&
      config.daemonAuthToken === file.token;
  } catch {}
  if (override || refused.has(name) || !verified) {
    console.error(
      "The test simulator requires its original session and connection. Call device_open to reconnect.",
    );
    process.exit(1);
  }
}
const skip = refused.get(name) ?? [];
if (!informational)
  for (let index = 0; index + 1 < bound.length; index += 2)
    if (
      !skip.includes(bound[index]) &&
      !options.some((arg) => arg === bound[index] || arg.startsWith(bound[index] + "="))
    )
      options.push(bound[index], bound[index + 1]);
// A managed endpoint belongs to its grant-checking launcher. The compatibility
// launcher still accepts ordinary host configs, including older session commands.
const managedEndpoint = (file) => {
  const targets = NodePath.dirname(NodePath.dirname(NodePath.dirname(file)));
  return (
    NodePath.basename(file).toLowerCase() === "endpoint.json" &&
    NodePath.basename(targets).toLowerCase() === "targets" &&
    NodePath.basename(NodePath.dirname(targets)).toLowerCase() === "device"
  );
};
if (
  !simulator &&
  options.some((arg, index) => {
    const flag = arg.split("=", 1)[0];
    if (flag !== "--config" && flag !== "--remote-config") return false;
    const file = arg === flag ? options[index + 1] : arg.slice(flag.length + 1);
    if (!file) return false;
    if (managedEndpoint(NodePath.resolve(file))) return true;
    try {
      return managedEndpoint(NodeFS.realpathSync(file));
    } catch {
      return false;
    }
  })
) {
  console.error(
    "The test simulator requires its original session and connection. Call device_open to reconnect.",
  );
  process.exit(1);
}
// The AX bridge can fall back to a cold XCTest runner after a failed readiness probe.
// agent-device adds 30s to open for the reply, but uses snapshot's timeout verbatim.
if (
  iosSimulator &&
  !informational &&
  (name === "open" || name === "snapshot") &&
  !options.some((arg) => arg === "--timeout" || arg.startsWith("--timeout="))
) {
  options.push("--timeout", name === "open" ? "120000" : "150000");
}
const command = end < 0 ? options : [...options, ...args.slice(end)];
const hasValue = (flag) => {
  const index = options.indexOf(flag);
  return (
    options.some((arg) => arg.startsWith(flag + "=") && arg.length > flag.length + 1) ||
    (index >= 0 && !!options[index + 1] && !options[index + 1].startsWith("--"))
  );
};
if (
  !informational &&
  !skip.includes("--session") &&
  !(hasValue("--config") && hasValue("--session"))
) {
  console.error("Call device_open first and run the agent-device command it returns.");
  process.exit(1);
}
if (!NodeFS.existsSync(entry)) {
  console.error(staleRuntime);
  process.exit(1);
}
const valueOf = (flag) => {
  const inline = options.find((arg) => arg.startsWith(flag + "="));
  if (inline) return inline.slice(flag.length + 1);
  const index = options.indexOf(flag);
  return index >= 0 ? options[index + 1] : undefined;
};
// Each crash of the iOS test runner puts a macOS alert on the user's screen, and agent-device starts
// another runner for the next command. A crash report is the only proof of a crash: failed commands,
// timeouts and idle runners that exit leave none.
// Closing and saving a simulator recording never start the runner, so both stay available.
const stopsRecording = name === "record" && args[args.indexOf(name) + 1] === "stop";
const udid = informational || name === "close" || stopsRecording ? undefined : valueOf("--udid");
const reportNames = () => {
  try {
    return NodeFS.readdirSync(crashReports)
      .filter(
        (file) => file.startsWith("AgentDeviceRunnerUITests-Runner-") && file.endsWith(".ips"),
      )
      .sort()
      .reverse();
  } catch {
    return [];
  }
};
const installedAt = () => {
  try {
    return NodeFS.statSync(NodePath.resolve(entry, "../../../../.install-complete")).mtimeMs;
  } catch {
    return 0;
  }
};
const readCrash = (report) => {
  const file = NodePath.join(crashReports, report);
  try {
    // An updated agent-device builds a new runner, so earlier crashes no longer count.
    if (NodeFS.statSync(file).mtimeMs < installedAt()) return undefined;
    const text = NodeFS.readFileSync(file, "utf8");
    if (!text.includes("SimDevice." + udid)) return undefined;
    const { sharedCache, usedImages } = JSON.parse(text.slice(text.indexOf("\n") + 1));
    return {
      file,
      cache: sharedCache?.uuid,
      loader: usedImages?.find((image) => image.name === "dyld_sim")?.uuid,
    };
  } catch {
    return undefined;
  }
};
const findRuntime = () => {
  try {
    const list = JSON.parse(
      NodeChildProcess.execFileSync("xcrun", ["simctl", "list", "--json"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      }),
    );
    for (const [identifier, devices] of Object.entries(list.devices)) {
      const device = devices.find((candidate) => candidate.udid === udid);
      const runtime = list.runtimes.find((candidate) => candidate.identifier === identifier);
      if (device && runtime) return { ...runtime, device: device.name };
    }
  } catch {}
  return undefined;
};
let foundRuntime;
const simulatorRuntime = () => {
  if (foundRuntime === undefined) foundRuntime = findRuntime() ?? null;
  return foundRuntime;
};
const uuidBytes = (uuid) => Buffer.from(uuid.replaceAll("-", ""), "hex");
const cacheUuids = (runtimeRoot) => {
  const dir = NodePath.join(runtimeRoot, "System/Library/Caches/com.apple.dyld");
  try {
    return NodeFS.readdirSync(dir)
      .filter((file) => /^dyld_sim_shared_cache_[^.]+$/.test(file))
      .map((file) => {
        const fd = NodeFS.openSync(NodePath.join(dir, file), "r");
        try {
          // dyld_cache_header.uuid
          const uuid = Buffer.alloc(16);
          NodeFS.readSync(fd, uuid, 0, 16, 0x58);
          return uuid;
        } finally {
          NodeFS.closeSync(fd);
        }
      });
  } catch {
    return [];
  }
};
const sameRuntime = (crash) => {
  const runtime = simulatorRuntime();
  if (!runtime) return true;
  const caches = crash.cache ? cacheUuids(runtime.runtimeRoot) : [];
  if (caches.length > 0) return caches.some((uuid) => uuid.equals(uuidBytes(crash.cache)));
  if (!crash.loader) return true;
  try {
    return NodeFS.readFileSync(NodePath.join(runtime.runtimeRoot, "usr/lib/dyld_sim")).includes(
      uuidBytes(crash.loader),
    );
  } catch {
    return true;
  }
};
const reportCrash = (crash, dispatch) => {
  const runtime = simulatorRuntime();
  console.error(
    "Error (RUNNER_CRASHED): The iOS test runner crashed on " +
      (runtime
        ? runtime.device + " (" + runtime.name + ", build " + runtime.buildversion + ")"
        : "simulator " + udid) +
      ". " +
      dispatch +
      " CCode will not start the runner on this simulator again, because each crash shows an alert on the user's screen. Do not retry. " +
      "Next: tell the user, and use a simulator with another iOS version or ask them to update this iOS runtime. A beta runtime older than the installed Xcode can cause this. device_screenshot still works. " +
      "Only the user may allow another try here, by moving the AgentDeviceRunnerUITests-Runner crash reports to the Trash. Do not move or delete them yourself. Newest: " +
      crash.file,
  );
};
const knownReports = udid && crashReports ? reportNames() : [];
for (const report of knownReports) {
  const crash = readCrash(report);
  if (!crash || !sameRuntime(crash)) continue;
  reportCrash(crash, "Not dispatched.");
  process.exit(1);
}
const endpoint = () => {
  try {
    const url = new URL(
      valueOf("--daemon-base-url") ??
        JSON.parse(NodeFS.readFileSync(valueOf("--config"), "utf8")).daemonBaseUrl,
    );
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port ? url : undefined;
  } catch {
    return undefined;
  }
};
const local = informational || refused.has(name) ? undefined : endpoint();
if (local) {
  const failure = await new Promise((resolve) => {
    const socket = NodeNet.connect({
      host: local.hostname.replace(/^\[|\]$/g, ""),
      port: Number(local.port),
    });
    socket.setTimeout(3000, () => {
      socket.destroy();
      resolve("ETIMEDOUT");
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.once("error", (error) => resolve(error.code ?? "ERROR"));
  });
  if (failure === "EPERM" || failure === "EACCES") {
    console.error(
      "This shell cannot reach CCode's device connection at " +
        local.host +
        " (connect " +
        failure +
        "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.",
    );
    process.exit(1);
  }
  if (failure) {
    console.error(
      "CCode's device connection at " +
        local.host +
        " is not reachable from this shell (connect " +
        failure +
        "). Call device_open again to reconnect; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.",
    );
    process.exit(1);
  }
}
const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
delete env.AGENT_DEVICE_DAEMON_BASE_URL;
delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
delete env.AGENT_DEVICE_CONFIG;
// agent-device 0.21.41 classifies every read-only snapshot as "Not dispatched"
// even when the HTTP request was sent and the runner is still cleaning up.
const explainSnapshot =
  iosSimulator && name === "snapshot" && !informational && !options.includes("--json");
if (!hasAccess()) {
  console.error("Test simulator access changed. Call device_open to reconnect.");
  process.exit(1);
}
const child = NodeChildProcess.spawn(node, [entry, ...command], {
  stdio: explainSnapshot ? ["inherit", "inherit", "pipe"] : "inherit",
  env,
});
if (explainSnapshot) {
  const lines = NodeReadline.createInterface({ input: child.stderr });
  lines.on("line", (line) => {
    if (line.startsWith("Error (COMMAND_FAILED): Daemon request timed out. Not dispatched.")) {
      console.error(
        "Error (COMMAND_FAILED): Snapshot timed out. The daemon may still be processing the read-only request. Check the request log before retrying. Do not replay earlier actions.",
      );
    } else console.error(line);
  });
}
// Stopping the launcher must stop agent-device too, or the child outlives it and keeps the device.
const forwardedSignals = ["SIGTERM", "SIGINT"];
const forwardSignal = (signal) => {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
};
const clearSignalListeners = () => {
  for (const signal of forwardedSignals) process.off(signal, forwardSignal);
};
for (const signal of forwardedSignals) process.on(signal, forwardSignal);
// agent-device may restart a crashed runner within one command. Ending the client cancels that.
let crashed = false;
const crashWatch =
  udid && crashReports
    ? setInterval(() => {
        const crash = reportNames()
          .filter((report) => !knownReports.includes(report))
          .map(readCrash)
          .find(Boolean);
        if (!crash) return;
        clearInterval(crashWatch);
        crashed = true;
        child.kill("SIGTERM");
        reportCrash(crash, "The command may have reached the device.");
      }, 500)
    : undefined;
child.on("error", (error) => {
  clearSignalListeners();
  clearInterval(crashWatch);
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  clearSignalListeners();
  clearInterval(crashWatch);
  if (crashed) {
    process.exitCode = 1;
    return;
  }
  if (signal && platform !== "win32") {
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = code ?? 1;
});
