import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { HostPressureProcess } from "@t3tools/contracts/resourceTelemetry";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const HEAVIEST_PROCESS_COUNT = 5;
const MIN_CORES = 0.25;
const MAX_NAME_LENGTH = 80;
// Codex runs its tools a few levels below the server; deeper processes inherit their owner.
const MAX_OWNER_DEPTH = 5;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly cpuSeconds: number;
  readonly memoryBytes: number;
  /** An executable path on macOS, a short name on Linux. */
  readonly command: string;
}

export interface ProcessScan {
  readonly at: number;
  readonly rows: ReadonlyArray<ProcessRow>;
  readonly owners: ReadonlyMap<number, ThreadOwner>;
}

export interface ThreadOwner {
  readonly threadId: ThreadId;
  readonly kind: "agent" | "terminal";
}

/** `[days-]hours:minutes:seconds` on Linux, `minutes:seconds.hundredths` on macOS. */
export function parseCpuTime(text: string): number {
  const [clock = "", days = "0"] = text.split("-").toReversed();
  return clock.split(":").reduce((total, part) => total * 60 + Number(part), 0) + +days * 86_400;
}

export function parseProcessRows(output: string): ReadonlyArray<ProcessRow> {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match === null) return [];
    return [
      {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        cpuSeconds: parseCpuTime(match[3]!),
        memoryBytes: Number(match[4]) * 1024,
        command: match[5]!.trim(),
      },
    ];
  });
}

const UNITS = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 } as const;

/** Rows of macOS `top -stats pid,mem`, such as `74430 8510M+`. */
export function parseTopMemory(output: string): ReadonlyMap<number, number> {
  return new Map(
    [...output.matchAll(/^(\d+)\*?\s+([\d.]+)([BKMGT])[+-]?\s*$/gm)].map((match) => [
      Number(match[1]),
      Math.round(Number(match[2]) * UNITS[match[3] as keyof typeof UNITS]),
    ]),
  );
}

/** The app a process belongs to, else its command name. */
export function describeCommand(command: string): {
  readonly kind: "app" | "process";
  readonly name: string;
} {
  // Compilers and git ship inside Xcode.app, but quitting Xcode would not stop them.
  const path = command.split("/Contents/Developer/").at(-1)!;
  const app = /(?:^|\/)([^/]+)\.app\//.exec(path)?.[1]?.trim();
  if (app) return { kind: "app", name: app.slice(0, MAX_NAME_LENGTH).trim() };
  // A process can retitle itself with its arguments; Linux caps names at 15 characters anyway.
  const title = command.length > 15 ? command.split(/\s/, 1)[0]! : command;
  const file = (command.startsWith("/") ? path.slice(path.lastIndexOf("/") + 1) : title)
    .replace(/^-/, "")
    // com.apple.WebKit.WebContent reads better as WebKit.
    .replace(/^com\.apple\.([^.]+).*$/, "$1")
    .slice(0, MAX_NAME_LENGTH)
    .trim();
  return { kind: "process", name: file || "unknown" };
}

/**
 * Sums processes by thread, app or command. CPU is what each used since the previous scan, so a
 * process missing from that scan started after it and counts in full.
 */
export function heaviestProcesses(input: {
  readonly scan: ProcessScan;
  readonly previous: ProcessScan | null;
  readonly by: "memory" | "cpu";
  readonly serverPid: number;
}): ReadonlyArray<HostPressureProcess> {
  const { scan, previous, by, serverPid } = input;
  const elapsedSeconds = previous === null ? 0 : (scan.at - previous.at) / 1000;
  if (by === "cpu" && elapsedSeconds <= 0) return [];
  const before = new Map(previous?.rows.map((row) => [row.pid, row.cpuSeconds]));
  const size = (row: ProcessRow) => {
    if (by === "memory") return row.memoryBytes;
    const used = row.cpuSeconds - (before.get(row.pid) ?? 0);
    // A lower total means the pid was reused.
    return (used < 0 ? row.cpuSeconds : used) / elapsedSeconds;
  };
  const byPid = new Map(scan.rows.map((row) => [row.pid, row]));
  const ownerOf = (row: ProcessRow) => {
    let current: ProcessRow | undefined = row;
    const visited = new Set<number>();
    while (current !== undefined && current.pid !== serverPid && !visited.has(current.pid)) {
      const owner = scan.owners.get(current.pid);
      if (owner !== undefined) return owner;
      visited.add(current.pid);
      current = byPid.get(current.ppid);
    }
    return undefined;
  };
  const server = byPid.get(serverPid);
  const serverApp = server === undefined ? null : describeCommand(server.command);
  const groups = new Map<
    string,
    {
      kind: HostPressureProcess["kind"];
      threadId: ThreadId | null;
      size: number;
      count: number;
      names: Map<string, number>;
    }
  >();
  for (const row of scan.rows) {
    const described = describeCommand(row.command);
    const owner = ownerOf(row);
    const isSelf =
      row.pid === serverPid ||
      (described.kind === "app" && serverApp?.kind === "app" && described.name === serverApp.name);
    const kind = owner?.kind ?? (isSelf ? "self" : described.kind);
    const key =
      owner !== undefined
        ? `${kind}:${owner.threadId}`
        : isSelf
          ? "self"
          : `${kind}:${described.name}`;
    const group = groups.get(key) ?? {
      kind,
      threadId: owner?.threadId ?? null,
      size: 0,
      count: 0,
      names: new Map<string, number>(),
    };
    const used = size(row);
    group.size += used;
    group.count++;
    group.names.set(described.name, (group.names.get(described.name) ?? 0) + used);
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.size > (by === "cpu" ? MIN_CORES : 0))
    .toSorted((left, right) => right.size - left.size)
    .slice(0, HEAVIEST_PROCESS_COUNT)
    .map((group) => ({
      kind: group.kind,
      // For a thread, the command inside it that uses the most.
      name: [...group.names].reduce((top, entry) => (entry[1] > top[1] ? entry : top))[0],
      threadId: group.threadId,
      processCount: group.count,
      memoryBytes: by === "memory" ? Math.round(group.size) : null,
      cpuCores: by === "cpu" ? group.size : null,
    }));
}

/** `environment` holds NUL-separated entries on Linux; macOS `ps -E` joins them, after the arguments, with spaces. */
export function parseOwner(
  environment: string,
  separator: "\0" | " ",
  inherited: string | undefined,
): ThreadOwner | null {
  const entries = environment.split(separator);
  const prefix = `${AGENT_THREAD_ENV}=`;
  const value = entries.find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
  // A server started by an agent passes that agent's thread on to everything it runs.
  if (!value || value === inherited) return null;
  return {
    threadId: ThreadId.make(value),
    kind: entries.includes("TERM_PROGRAM=t3code") ? "terminal" : "agent",
  };
}

/** Reads every process on a Mac or Linux machine, and which of the server's belong to a thread. */
export const makeScan = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const run = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make(command, args, {
          env: { LC_ALL: "C" },
          extendEnv: true,
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        // `ps` can stall for over 15 seconds on the overloaded machine it has to describe.
        Effect.timeout("30 seconds"),
        Effect.orElseSucceed(() => ""),
      );

  const readEnvironments = (pids: ReadonlyArray<number>) =>
    platform === "linux"
      ? Effect.forEach(
          pids,
          (pid) =>
            fs.readFileString(`/proc/${pid}/environ`).pipe(
              Effect.orElseSucceed(() => ""),
              Effect.map((text) => [pid, text] as const),
            ),
          { concurrency: 16 },
        )
      : run("/bin/ps", ["-E", "-ww", "-o", "pid=,command=", "-p", pids.join(",")]).pipe(
          Effect.map((output) =>
            [...output.matchAll(/^\s*(\d+)\s(.*)$/gm)].map(
              (match) => [Number(match[1]), match[2]!] as const,
            ),
          ),
        );

  // Top down, stopping at the first owner: an agent's own children cannot claim another thread,
  // and most of the tree is never read.
  const readOwners = Effect.fnUntraced(function* (rows: ReadonlyArray<ProcessRow>) {
    const children = Map.groupBy(rows, (row) => row.ppid);
    const owners = new Map<number, ThreadOwner>();
    let level = [process.pid];
    for (let depth = 0; depth < MAX_OWNER_DEPTH; depth++) {
      const pids = level.flatMap((pid) => children.get(pid)?.map((row) => row.pid) ?? []);
      if (pids.length === 0) break;
      for (const [pid, text] of yield* readEnvironments(pids)) {
        const owner = parseOwner(
          text,
          platform === "linux" ? "\0" : " ",
          environment[AGENT_THREAD_ENV],
        );
        if (owner !== null) owners.set(pid, owner);
      }
      level = pids.filter((pid) => !owners.has(pid));
    }
    return owners;
  });

  // Untraced: it repeats while the machine is overloaded.
  return Effect.fnUntraced(function* (by: "memory" | "cpu") {
    const at = yield* Clock.currentTimeMillis;
    // `ps` and `top` are setuid root on macOS, so they also measure system processes.
    const rows = parseProcessRows(
      yield* run(platform === "darwin" ? "/bin/ps" : "ps", [
        "-A",
        "-o",
        "pid=,ppid=,time=,rss=,comm=",
      ]),
    );
    if (rows.length === 0) return null;
    // Resident size leaves out compressed memory, which is most of it under pressure. `top` costs
    // a second of CPU, so it runs only when memory is the problem.
    const footprints =
      platform === "darwin" && by === "memory"
        ? parseTopMemory(yield* run("/usr/bin/top", ["-l", "1", "-stats", "pid,mem"]))
        : null;
    return {
      at,
      rows:
        footprints === null
          ? rows
          : rows.map((row) => ({
              ...row,
              memoryBytes: footprints.get(row.pid) ?? row.memoryBytes,
            })),
      owners: yield* readOwners(rows),
    } satisfies ProcessScan;
  });
});
