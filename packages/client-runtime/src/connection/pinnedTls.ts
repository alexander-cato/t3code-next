import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { translatableDetail } from "../errors/translatable.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { ConnectionBlockedError } from "./model.ts";

function pinnedTlsRequired() {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(msg("This environment requires its enrolled T3 Connect TLS address.")),
  });
}

function parseUrl(input: string | undefined): URL | null {
  if (input === undefined) return null;
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

export const findPinnedTlsEnrollment = Effect.fnUntraced(function* (input: {
  readonly environmentId?: string | undefined;
  readonly httpBaseUrl?: string | undefined;
  readonly wsBaseUrl?: string | undefined;
  readonly required?: boolean | undefined;
}) {
  const enrollments = yield* yield* ClientCapabilities.PinnedTlsEnrollments;
  const http = parseUrl(input.httpBaseUrl);
  const ws = parseUrl(input.wsBaseUrl);
  const enrollment = enrollments.find(
    (entry) =>
      entry.environmentId === input.environmentId ||
      [entry.origin, entry.carrierOrigin].some((origin) => {
        if (origin === undefined) return false;
        const address = parseUrl(origin);
        return address !== null && (address.host === http?.host || address.host === ws?.host);
      }),
  );
  if (enrollment === undefined) {
    return input.required ? yield* pinnedTlsRequired() : undefined;
  }
  if (
    http?.origin !== enrollment.origin ||
    http.username ||
    http.password ||
    ws?.protocol !== "wss:" ||
    `https://${ws.host}` !== enrollment.origin ||
    ws.username ||
    ws.password ||
    (input.environmentId !== undefined && input.environmentId !== enrollment.environmentId)
  ) {
    return yield* pinnedTlsRequired();
  }
  return enrollment;
});
