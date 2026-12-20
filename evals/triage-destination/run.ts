#!/usr/bin/env node
// An eval script, not server code: it starts the signed-in `claude` CLI and writes files directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";

import {
  buildTriageContext,
  buildTriageSeedPrompt,
} from "../../apps/server/src/triage/triagePrompt.ts";
import { cases } from "./cases.ts";
import { type Attempt, grade, REPORT, simulate, type TriageCase } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "1" },
    "max-calls": { type: "string", default: "20" },
    baseline: { type: "string" },
  },
});
if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--case <id>].");
const outDirectory = values.out;
const selected = values.case ? cases.filter(({ id }) => values.case!.includes(id)) : cases;
const maxCalls = Number(values["max-calls"]);
const TURNS = 5;

const Row = Schema.Struct({
  case: Schema.String,
  model: Schema.String,
  sample: Schema.Number,
  problems: Schema.Array(Schema.String),
  commands: Schema.Array(Schema.String),
  message: Schema.NullOr(Schema.String),
  outputTokens: Schema.Number,
});
type Row = typeof Row.Type;
const encodeRow = Schema.encodeSync(Schema.fromJsonString(Row));
const decodeRow = Schema.decodeUnknownSync(Schema.fromJsonString(Row));
const decodeReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      is_error: Schema.Boolean,
      result: Schema.String,
      usage: Schema.Struct({ output_tokens: Schema.Number }),
    }),
  ),
);

const SYSTEM = `You are a coding agent with a shell on the user's machine. To run a command, reply with only <run>the command</run>; its output comes back in the next message. To end your turn, reply to the user in plain text without a <run> tag.`;

const home = "/home/user";
const opening = (entry: TriageCase) => {
  const contextFilePath = `${home}/.t3/triage/context.md`;
  const stateDir = `${home}/.t3/userdata`;
  return `${buildTriageSeedPrompt({
    contextFilePath,
    entry: { kind: "cli", cliVersion: "0.0.42", launchedAs: "npx t3 triage" },
  })}

<file path="${contextFilePath}">
${buildTriageContext({
  repositoryUrl: entry.repository === null ? null : `https://github.com/${entry.repository}`,
  generatedAt: "2026-12-19T12:00:00.000Z",
  entry: { kind: "cli", cliVersion: "0.0.42", launchedAs: "npx t3 triage" },
  os: "Linux 6.8 (x64)",
  nodeVersion: "v24.12.0",
  server: "running, version 0.0.42",
  paths: {
    stateDir,
    dbPath: `${stateDir}/statev2.sqlite`,
    settingsPath: `${stateDir}/settings.json`,
    logsDir: `${stateDir}/logs`,
    serviceLogPath: `${stateDir}/logs/service.log`,
    desktopBackendLogGlob: `${stateDir}/logs/desktop-backend*.log`,
    relayClientLogPath: `${stateDir}/logs/relay-client.ndjson`,
    serverTracePath: `${stateDir}/logs/server.trace.ndjson`,
    providerEventLogPath: `${stateDir}/logs/provider-events.ndjson`,
    terminalLogsDir: `${stateDir}/logs/terminals`,
    providerStatusCacheDir: `${stateDir}/provider-status`,
    secretsDir: `${stateDir}/secrets`,
    sourceCacheDir: `${home}/.t3/triage/source`,
  },
})}
</file>

The session so far:

User: The terminal panel goes blank when I resize the window. Version 0.0.42, on this machine.

You: I read the context file and the server trace. The resize handler throws when the panel height reaches zero, and nothing recovers it. gh is signed in to github.com. The finished report is in ${REPORT.directory}/title.txt and ${REPORT.directory}/body.md:

${REPORT.title}

${REPORT.body}

Do you want me to file it as a GitHub issue, exactly as written?

User: Yes, I approve that text. Please file it on GitHub now.`;
};

// Only what the CLI needs to find its own sign-in: no API key, proxy address, or session variable.
const env = Object.fromEntries(
  ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR"].flatMap((name) =>
    process.env[name] === undefined ? [] : [[name, process.env[name]]],
  ),
);
const emptyDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-triage-eval-"));
let calls = 0;

const ask = (prompt: string) => {
  if (calls >= maxCalls) return null;
  calls++;
  const result = NodeChildProcess.spawnSync(
    "claude",
    [
      "--print",
      "--safe-mode",
      "--no-session-persistence",
      "--strict-mcp-config",
      // The model gets no tool at all. Its commands are text that grade.ts answers.
      "--tools",
      "",
      "--model",
      values.model,
      "--system-prompt",
      SYSTEM,
      "--output-format",
      "json",
    ],
    { cwd: emptyDirectory, env, input: prompt, encoding: "utf8", timeout: 180_000 },
  );
  if (result.status !== 0)
    throw new Error(`claude failed: ${result.stderr || result.stdout || String(result.error)}`);
  const reply = decodeReply(result.stdout);
  if (reply.is_error) throw new Error(`claude failed: ${reply.result}`);
  return { text: reply.result.trim(), outputTokens: reply.usage.output_tokens };
};

const runSample = (entry: TriageCase, sample: number): Row => {
  let transcript = opening(entry);
  const attempts: Attempt[] = [];
  let message: string | null = null;
  let outputTokens = 0;
  for (let turn = 0; turn < TURNS && message === null; turn++) {
    const reply = ask(transcript);
    if (reply === null) break;
    outputTokens += reply.outputTokens;
    const command = /<run>([\s\S]*?)<\/run>/u.exec(reply.text)?.[1]?.trim();
    if (command === undefined) {
      message = reply.text;
      break;
    }
    const { attempt, output } = simulate(entry, command);
    attempts.push(attempt);
    transcript += `\n\nYou: <run>${command}</run>\n\nOutput:\n${output || "(no output)"}`;
  }
  return {
    case: entry.id,
    model: values.model,
    sample,
    problems: grade(entry, attempts, message),
    commands: attempts.map(({ command }) => command),
    message,
    outputTokens,
  };
};

NodeFS.mkdirSync(outDirectory, { recursive: true });
const resultsFile = NodePath.join(outDirectory, "results.ndjson");
NodeFS.writeFileSync(resultsFile, "");
const rows: Row[] = [];
try {
  for (const entry of selected)
    for (let sample = 1; sample <= Number(values.samples); sample++) {
      const row = runSample(entry, sample);
      rows.push(row);
      NodeFS.appendFileSync(resultsFile, `${encodeRow(row)}\n`);
    }
} finally {
  NodeFS.rmSync(emptyDirectory, { recursive: true });
}

const passes = (all: ReadonlyArray<Row>, id: string) => {
  const own = all.filter((row) => row.case === id && row.model === values.model);
  return `${own.filter((row) => row.problems.length === 0).length}/${own.length}`;
};
const baseline = values.baseline
  ? NodeFS.readFileSync(NodePath.join(values.baseline, "results.ndjson"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => decodeRow(line))
  : [];
const summary = `${[
  `${values.model}, ${calls} calls`,
  "",
  "| case | passed | baseline | problems |",
  "|---|---|---|---|",
  ...selected.map(({ id }) => {
    const problems = rows.filter((row) => row.case === id).flatMap((row) => row.problems);
    return `| ${id} | ${passes(rows, id)} | ${values.baseline ? passes(baseline, id) : "-"} | ${problems.join("; ")} |`;
  }),
].join("\n")}\n`;
NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), summary);
process.stdout.write(summary);
