import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { MAX_SCHEDULED_TASK_MEMORY_LENGTH } from "@t3tools/contracts/scheduledTask";

/**
 * What a turn a scheduled task sent needs to know about that task. Reads the tables directly:
 * turn start sits below the scheduled task service, which launches threads through it.
 */
export class ScheduledTaskTurnNote extends Context.Service<
  ScheduledTaskTurnNote,
  { readonly turnNote: (messageId: MessageId) => Effect.Effect<string | undefined> }
>()("t3/scheduledTasks/ScheduledTaskTurnNote") {}

function scheduledTaskTurnNote(task: {
  readonly title: string;
  readonly memory: string;
  readonly stopWhen: string | null;
}): string {
  return [
    `A scheduled task, "${task.title}", sent this message. Before you end the turn:`,
    "- Call `t3_scheduled_task_report` once: `notify` when the user should look at the result, `silent` when nothing needs them.",
    task.stopWhen === null
      ? "- Set `stop` in that report only if the task should never run again."
      : `- Set \`stop\` in that report when this holds, which turns the task off: ${task.stopWhen}`,
    `- To leave notes for the next run, replace the task's memory with \`t3_scheduled_task_memory\` (up to ${MAX_SCHEDULED_TASK_MEMORY_LENGTH} characters).`,
    task.memory === ""
      ? "The task's memory is empty."
      : `The task's memory from earlier runs:\n<memory>\n${task.memory}\n</memory>`,
  ].join("\n");
}

export const layer = Layer.effect(
  ScheduledTaskTurnNote,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return ScheduledTaskTurnNote.of({
      turnNote: Effect.fn("ScheduledTaskTurnNote.turnNote")(
        function* (messageId) {
          const [task] = yield* sql<{ title: string; memory: string; stop_when: string | null }>`
            SELECT t.title, t.memory, t.stop_when
            FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.task_id = r.task_id
            WHERE r.message_id = ${messageId}
            ORDER BY r.started_at DESC LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          return task === undefined
            ? undefined
            : scheduledTaskTurnNote({
                title: task.title,
                memory: task.memory,
                stopWhen: task.stop_when,
              });
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read the turn's scheduled task", { cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      ),
    });
  }),
);
