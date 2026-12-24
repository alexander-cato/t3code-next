import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcesses from "./HostProcesses.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const SERVER = 10;
const row = (pid: number, ppid: number, command: string, cpuSeconds = 0, memoryBytes = 0) => ({
  pid,
  ppid,
  command,
  cpuSeconds,
  memoryBytes,
});
const scan = (
  at: number,
  rows: HostProcesses.ProcessScan["rows"],
  owners: ReadonlyArray<readonly [number, HostProcesses.ThreadOwner]> = [],
): HostProcesses.ProcessScan => ({ at, rows, owners: new Map(owners) });

describe("parsing", () => {
  it("reads a thread only from its own environment entry", () => {
    const threadId = ThreadId.make("thread-a");
    expect(
      HostProcesses.parseOwner(
        "NOTE=see T3CODE_THREAD_ID=other\0T3CODE_THREAD_ID=thread-a\0TERM_PROGRAM=t3code\0",
        "\0",
        undefined,
      ),
    ).toEqual({ threadId, kind: "terminal" });
    expect(
      HostProcesses.parseOwner("codex exec HOME=/home/me T3CODE_THREAD_ID=thread-a", " ", "other"),
    ).toEqual({ threadId, kind: "agent" });
    expect(HostProcesses.parseOwner("T3CODE_THREAD_ID=thread-a", " ", "thread-a")).toBeNull();
  });

  it.each([
    ["101:09.95", 6069.95],
    ["0:00.02", 0.02],
    ["01:02:03", 3723],
    ["2-01:00:00", 176_400],
  ])("reads the CPU time %s", (text, seconds) => {
    expect(HostProcesses.parseCpuTime(text)).toBeCloseTo(seconds);
  });

  it("reads ps rows whose path has spaces", () => {
    expect(
      HostProcesses.parseProcessRows("  12     1   0:01.50  2048 /Applications/A B.app/x y\n\n"),
    ).toEqual([row(12, 1, "/Applications/A B.app/x y", 1.5, 2048 * 1024)]);
  });

  it("reads top's memory column past its header", () => {
    const output = "Processes: 2 total\nPID    MEM\n74430  8510M+\n9      512K \n";
    expect([...HostProcesses.parseTopMemory(output)]).toEqual([
      [74430, 8510 * 1024 ** 2],
      [9, 512 * 1024],
    ]);
  });
});

describe("describeCommand", () => {
  it.each([
    [
      "/Applications/Slack.app/Contents/Frameworks/Slack Helper.app/Contents/MacOS/x",
      "app",
      "Slack",
    ],
    ["/Applications/Xcode.app/Contents/Developer/usr/bin/git", "process", "git"],
    ["/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/a", "app", "Simulator"],
    ["/System/Library/WebKit/com.apple.WebKit.WebContent", "process", "WebKit"],
    ["-zsh", "process", "zsh"],
    ["npm exec tool --token=secret", "process", "npm"],
    ["Isolated Web Co", "process", "Isolated Web Co"],
  ])("names %s", (command, kind, name) => {
    expect(HostProcesses.describeCommand(command)).toEqual({ kind, name });
  });
});

describe("heaviestProcesses", () => {
  const threadId = ThreadId.make("thread-1");

  it("credits a thread with everything its agent runs, named after the busiest command", () => {
    const owners = [[11, { threadId, kind: "agent" }]] as const;
    const before = scan(0, [row(SERVER, 1, "node", 5), row(11, SERVER, "claude", 1)], owners);
    const after = scan(
      10_000,
      [
        row(SERVER, 1, "node", 5),
        row(11, SERVER, "claude", 2),
        row(12, 11, "/bin/zsh", 0),
        // Started since the last scan, so all of its time counts.
        row(13, 12, "/usr/bin/cargo", 40),
        row(20, 1, "cargo", 10),
      ],
      owners,
    );
    expect(
      HostProcesses.heaviestProcesses({
        scan: after,
        previous: before,
        by: "cpu",
        serverPid: SERVER,
      }),
    ).toEqual([
      { kind: "agent", name: "cargo", threadId, processCount: 3, memoryBytes: null, cpuCores: 4.1 },
      {
        kind: "process",
        name: "cargo",
        threadId: null,
        processCount: 1,
        memoryBytes: null,
        cpuCores: 1,
      },
    ]);
  });

  it("keeps the server and its desktop app apart from apps the user can quit", () => {
    const heaviest = HostProcesses.heaviestProcesses({
      scan: scan(0, [
        row(1, 0, "/Applications/T3.app/Contents/MacOS/T3", 0, 100),
        row(SERVER, 1, "/Applications/T3.app/Contents/MacOS/T3", 0, 200),
        row(30, 1, "/Applications/Safari.app/Contents/MacOS/Safari", 0, 250),
      ]),
      previous: null,
      by: "memory",
      serverPid: SERVER,
    });
    expect(heaviest.map((entry) => [entry.kind, entry.name, entry.memoryBytes])).toEqual([
      ["self", "T3", 300],
      ["app", "Safari", 250],
    ]);
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("scanning", () => {
  it.live("measures this machine's processes and finds the thread that owns one", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
          { env: { T3CODE_THREAD_ID: "thread-scanned", TERM_PROGRAM: "other" }, extendEnv: true },
        ),
      );
      yield* child.stdout.pipe(Stream.take(1), Stream.runDrain);

      const scanned = yield* (yield* HostProcesses.makeScan)("cpu");
      const row = scanned?.rows.find((entry) => entry.pid === Number(child.pid));
      expect(row?.ppid).toBe(process.pid);
      expect(row?.memoryBytes).toBeGreaterThan(1024 ** 2);
      expect(scanned?.owners.get(Number(child.pid))).toEqual({
        threadId: "thread-scanned",
        kind: "agent",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
