import { msg } from "gt-i18n";

/**
 * The one name for each of two thread states, so no client grows its own word for them.
 * "Needs you": an agent waits on the user's answer or approval. "Finished": the user or a merged
 * pull request closed the work (stored as `settled`).
 */
export const NEEDS_YOU_LABEL = msg("Needs you");
export const FINISHED_LABEL = msg("Finished");
/** A command or change is held until the user allows it. Nothing runs meanwhile. */
export const WAITING_FOR_APPROVAL_LABEL = msg("Waiting for approval");
