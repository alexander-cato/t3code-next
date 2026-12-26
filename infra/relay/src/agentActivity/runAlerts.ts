import { RelayRunAlert } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import { runAlertPhase } from "./agentActivityAlerts.ts";
import { statusForPhase } from "./agentActivityAggregate.ts";
import { sanitizeApnsNotificationPayload } from "./agentActivityPayloads.ts";

/** A finished run's alert, with the thread it is from. Delivery never reads the thread's row. */
export const RunAlertDelivery = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  alert: RelayRunAlert,
});
export type RunAlertDelivery = typeof RunAlertDelivery.Type;

export function runAlertNotification({ environmentId, threadId, alert }: RunAlertDelivery) {
  return sanitizeApnsNotificationPayload({
    title: alert.threadTitle,
    body: alert.title ?? `${statusForPhase(runAlertPhase(alert))}: ${alert.projectTitle}`,
    environmentId,
    threadId,
    deepLink: alert.deepLink,
  });
}

/**
 * The same alert always gets the same id, so an environment that retries cannot ring twice. The
 * time tells apart the endings of a run whose workspace setup was retried.
 */
export const runAlertId = ({ environmentId, threadId, alert }: RunAlertDelivery) =>
  JSON.stringify([environmentId, threadId, alert.runId, alert.result, alert.completedAt]);

/** Read when the alert is sent: the user may have unlinked the host or muted it since. */
export const linkAllowsRunAlert = Effect.fn("relay.run_alerts.link_allows")(function* (
  links: EnvironmentLinks.EnvironmentLinks["Service"],
  input: { readonly userId: string; readonly environmentId: string },
) {
  const link = yield* links.getForUser(input);
  if (!link) return false;
  const users = yield* links.listDeliveryUsersForEnvironment({
    environmentId: input.environmentId,
    environmentPublicKey: link.environmentPublicKey,
  });
  return users.some((user) => user.userId === input.userId && user.notificationsEnabled);
});
