import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { BearerConnectionProfile } from "../src/connection/catalog.ts";
import { PinnedTlsEnrollments, type PinnedTlsEnrollment } from "../src/platform/capabilities.ts";
import * as Story from "../testkit/story/Story.ts";

const host = Story.Host.define("env-pinned", {
  label: "Pinned Host",
  httpBaseUrl: "https://remote.example.test",
});

const pairingInput = { host: "remote.example.test", pairingCode: "pairing-code-1" };

const enrolled = (...enrollments: ReadonlyArray<PinnedTlsEnrollment>) =>
  Effect.provideService(PinnedTlsEnrollments, Effect.succeed(enrollments));

describe("Spec: Pinned TLS enrollment", () => {
  it.effect.each([false, true])("records enrollment %s on the paired profile", (isEnrolled) =>
    Story.make({ name: "pinned-tls-profile", hosts: [host] })(
      Story.do("pair", (state) =>
        Effect.gen(function* () {
          yield* state
            .onboarding()
            .registerPairing(pairingInput)
            .pipe(
              isEnrolled
                ? enrolled({
                    environmentId: host.environmentId,
                    origin: "https://remote.example.test",
                  })
                : enrolled(),
            );
          const profiles = [...state.storage.profiles.values()] as BearerConnectionProfile[];
          expect(profiles.map((profile) => profile.transport)).toEqual([
            isEnrolled ? "pinned_tls" : undefined,
          ]);
        }),
      ),
    ),
  );

  it.effect("never spends a pairing code on an address the enrollment does not name", () =>
    Story.make({ name: "pinned-tls-mismatch", hosts: [host] })(
      Story.do("pair with a mismatched enrollment", (state) =>
        Effect.gen(function* () {
          const error = yield* state
            .onboarding()
            .registerPairing(pairingInput)
            .pipe(
              enrolled({
                environmentId: host.environmentId,
                origin: "https://enrolled.example.test",
              }),
              Effect.flip,
            );
          expect(error).toMatchObject({ reason: "configuration" });
          expect(state.host(host).httpRequests.map((request) => request.pathname)).toEqual([
            "/.well-known/t3/environment",
          ]);
        }),
      ),
    ),
  );

  it.effect("rejects the public carrier address before connecting", () =>
    Story.make({ name: "pinned-tls-carrier", hosts: [host] })(
      Story.do("pair through the carrier", (state) =>
        Effect.gen(function* () {
          const error = yield* state
            .onboarding()
            .registerPairing(pairingInput)
            .pipe(
              enrolled({
                environmentId: host.environmentId,
                origin: "https://enrolled.t3-connect.invalid",
                carrierOrigin: "https://remote.example.test",
              }),
              Effect.flip,
            );
          expect(error).toMatchObject({ reason: "configuration" });
          expect(state.host(host).httpRequests).toEqual([]);
        }),
      ),
    ),
  );

  it.effect("commits the enrollment only after persisting the paired route", () =>
    Story.make({ name: "pinned-tls-commit-order", hosts: [host] })(
      Story.do("hold the registration write", (state) =>
        Effect.gen(function* () {
          const writing = yield* Deferred.make<void>();
          const finishWrite = yield* Deferred.make<void>();
          let committed = false;
          state.storage.beforeRegister = () =>
            Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(finishWrite)));
          const pairing = yield* state
            .onboarding()
            .registerPairing(
              pairingInput,
              Effect.sync(() => {
                committed = true;
              }),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(writing);
          expect(committed).toBe(false);
          yield* Deferred.succeed(finishWrite, undefined);
          yield* Fiber.join(pairing);
          expect(committed).toBe(true);
        }),
      ),
    ),
  );

  it.effect("does not ask the relay to authorize a locally enrolled environment", () =>
    Story.make({ name: "pinned-tls-relay", hosts: [host] })(
      Story.do("authorize over the relay", (state) =>
        Effect.gen(function* () {
          const error = yield* state
            .auth()
            .authorizeDpop({ expectedEnvironmentId: host.environmentId })
            .pipe(
              enrolled({
                environmentId: host.environmentId,
                origin: "https://remote.example.test",
              }),
              Effect.flip,
            );
          expect(error).toMatchObject({ reason: "configuration" });
          expect(state.relay.connectCalls).toHaveLength(0);
          expect(state.host(host).httpRequests).toEqual([]);
        }),
      ),
    ),
  );
});
