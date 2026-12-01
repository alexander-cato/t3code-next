import { ConnectionOnboarding, ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";

import {
  hasPinnedTlsRoute,
  pinnedTlsAddress,
  pinnedTlsAvailable,
  pinnedTlsEnrollmentId,
  savePinnedTlsEnrollment,
} from "../native/pinnedTls";
import { connectionAtomRuntime } from "./runtime";

export { pinnedTlsAvailable };

interface EnrollmentInput {
  readonly environment: RelayClientEnvironmentRecord;
  readonly environmentCertificatePem: string;
  readonly clientIdentityBase64: string;
  readonly clientIdentityPassword: string;
  readonly pairingUrl: string;
}

export const enrollPinnedTlsEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:enroll-pinned-tls",
  scheduler: createAtomCommandScheduler(),
  concurrency: { mode: "serial", key: (input: EnrollmentInput) => input.environment.environmentId },
  execute: Effect.fn("mobile.connection.enrollPinnedTls")(function* (input: EnrollmentInput) {
    if (!pinnedTlsAvailable) {
      return yield* new ConnectionBlockedError({
        reason: "unsupported",
        detail: msg("This build of the mobile app does not support pinned TLS."),
      });
    }
    const { environment, pairingUrl, ...identity } = input;
    const prepared = yield* Effect.try({
      try: () => {
        const endpoint = new URL(environment.endpoint.httpBaseUrl);
        const target = resolveRemotePairingTarget({ pairingUrl });
        if (
          environment.transport !== "pinned_tls" ||
          endpoint.protocol !== "https:" ||
          endpoint.username ||
          endpoint.password ||
          endpoint.href !== `${endpoint.origin}/` ||
          new URL(target.httpBaseUrl).origin !== endpoint.origin ||
          !identity.clientIdentityPassword ||
          identity.environmentCertificatePem.length > 64 * 1024 ||
          identity.clientIdentityBase64.length > 128 * 1024
        ) {
          throw new Error();
        }
        return { origin: endpoint.origin, credential: target.credential };
      },
      catch: () =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: msg(
            "Use the enrolled environment’s HTTPS address and its matching pairing link.",
          ),
        }),
    });
    const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
    const targetStore = yield* Persistence.ConnectionTargetStore;
    const id = yield* Effect.promise(() => pinnedTlsEnrollmentId(environment.environmentId));
    const origin = new URL(pinnedTlsAddress(id)).origin;
    const context = yield* Effect.context<never>();
    const hasSavedRoute = () =>
      Effect.runPromiseWith(context)(
        Effect.map(targetStore.list, (targets) =>
          hasPinnedTlsRoute(targets, environment.environmentId, origin),
        ),
      );
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const enrollment = yield* Effect.tryPromise({
          try: () =>
            savePinnedTlsEnrollment(
              environment.environmentId,
              id,
              { origin: prepared.origin, ...identity },
              hasSavedRoute,
            ),
          catch: () =>
            new ConnectionBlockedError({
              reason: "configuration",
              detail: msg(
                "Could not import the pinned TLS identity. Check the certificate, identity file, and password.",
              ),
            }),
        });
        return yield* restore(
          onboarding.registerPairing(
            {
              host: pinnedTlsAddress(id),
              pairingCode: prepared.credential,
              expectedEnvironmentId: environment.environmentId,
              transport: "pinned_tls",
            },
            Effect.promise(async () => {
              // A failed marker update is retried against the committed catalog at startup.
              await enrollment?.commit().catch(() => undefined);
            }),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              await enrollment?.rollback().catch(() => undefined);
            }),
          ),
        );
      }),
    );
  }),
});
