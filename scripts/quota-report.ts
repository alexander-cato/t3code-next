#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

class ReportError extends Schema.TaggedError<ReportError>()("ReportError", {
  message: Schema.String,
}) {}
const auxiliarySpan = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.Literal("provider.auxiliary"),
      startTimeUnixNano: Schema.String,
      attributes: Schema.Struct({
        operation: Schema.String,
        instance: Schema.String,
        model: Schema.String,
      }),
    }),
  ),
);

export const report = Effect.fn("quota.report")(function* (input: { home: string; days: number }) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const data = path.resolve(input.home, "userdata");
  const since = DateTime.subtract(yield* DateTime.now, { days: input.days });
  const sql = `
WITH runs AS (
  SELECT r.run_id, r.thread_id, r.provider_instance_id AS provider,
    json_extract(r.payload_json,'$.modelSelection.model') AS model,
    CASE
      WHEN json_extract(r.payload_json,'$.restartContinuationOfRunId') IS NOT NULL THEN 'restart'
      WHEN m.message_id LIKE 'limit-resume:%' THEN 'quota recovery'
      WHEN m.message_id LIKE 'orchestrator-news:%' THEN 'orchestrator'
      WHEN json_type(m.payload_json,'$.notification.source.pullRequest')='object' THEN 'PR watch'
      WHEN json_extract(m.payload_json,'$.notification.source.work')='subagent' THEN 'subagent report'
      ELSE coalesce(json_extract(m.payload_json,'$.notification.source.kind'),
                    json_extract(m.payload_json,'$.creationSource'),'unknown')
    END AS trigger, r.status
  FROM orchestration_v2_projection_runs r
  LEFT JOIN orchestration_v2_projection_messages m ON m.thread_id=r.thread_id
    AND m.message_id=json_extract(r.payload_json,'$.userMessageId')
  WHERE r.requested_at >= '${DateTime.formatIso(since)}'
)
SELECT r.trigger, r.provider, r.model, count(distinct r.run_id) AS runs,
  count(distinct a.attempt_id) AS attempts, count(t.provider_turn_id) AS turns,
  count(distinct CASE WHEN r.status='failed' THEN r.run_id END) AS failed,
  count(json_extract(t.payload_json,'$.tokenUsage.usedTokens')) AS samples,
  round(avg(json_extract(t.payload_json,'$.tokenUsage.usedTokens'))) AS avg_context
FROM runs r
LEFT JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id AND a.thread_id=r.thread_id
LEFT JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id=a.attempt_id AND t.thread_id=r.thread_id
GROUP BY r.trigger, r.provider, r.model ORDER BY runs DESC;`;
  const query = ChildProcess.make(
    "sqlite3",
    ["-readonly", "-header", "-column", path.join(data, "statev2.sqlite"), sql],
    { stdout: "inherit", stderr: "inherit" },
  );
  yield* Console.log(
    "Runs since",
    DateTime.formatIso(since),
    "(context snapshots, not billed tokens)",
  );
  const code = yield* spawner.exitCode(query);
  if (code !== 0) return yield* new ReportError({ message: "Could not read CCode run history." });
  const counts = new Map<string, number>();
  const logs = path.join(data, "logs");
  const files = yield* fs.readDirectory(logs).pipe(Effect.orElseSucceed(() => []));
  for (const file of files.filter((name) => /^server\.trace\.ndjson(?:\.\d+)?$/.test(name))) {
    const content = yield* fs
      .readFileString(path.join(logs, file))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const line of content.split("\n")) {
      if (!line.includes('"provider.auxiliary"')) continue;
      const span = auxiliarySpan(line);
      if (
        span._tag === "None" ||
        Number(span.value.startTimeUnixNano) / 1e6 < DateTime.toEpochMillis(since)
      )
        continue;
      const { operation, instance, model } = span.value.attributes;
      const key = [operation, instance, model].join("\t");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  yield* Console.log(
    "Auxiliary calls in retained traces only (one operation may use multiple provider requests)",
  );
  if (counts.size === 0) yield* Console.log("No matching spans available.");
  for (const [key, count] of counts) yield* Console.log(count, key);
});

const command = Command.make(
  "quota-report",
  {
    home: Flag.String("home").pipe(Flag.withDescription("CCode home containing userdata")),
    days: Flag.Int("days").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))),
      Flag.withDefault(7),
    ),
  },
  report,
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
