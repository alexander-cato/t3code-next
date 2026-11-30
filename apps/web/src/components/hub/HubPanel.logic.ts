import { randomUUID } from "../../lib/utils";

/** One key per submitted task, reused if the same submission is retried after a failure. */
export function newHubTaskKey(): string {
  return `task-${randomUUID()}`;
}
