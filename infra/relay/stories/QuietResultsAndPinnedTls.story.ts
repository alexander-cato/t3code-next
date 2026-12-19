import { describe, expect, it } from "@effect/vitest";
import type { RelayManagedEndpointOrigin } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";

import * as EnvironmentLinks from "../src/environments/EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as Story from "../testkit/story/Story.ts";

const apnsPushes = (requests: ReadonlyArray<{ readonly bodyText: string }>) =>
  requests.map(
    (request) =>
      (
        JSON.parse(request.bodyText) as {
          readonly aps: { readonly event?: string; readonly alert?: unknown };
        }
      ).aps,
  );

const fcmMessages = (requests: ReadonlyArray<{ readonly bodyText: string }>) =>
  requests.map(
    (request) =>
      (
        JSON.parse(request.bodyText) as {
          readonly message: { readonly data: Record<string, string> };
        }
      ).message.data,
  );

describe("Spec: quiet agent results, Live Activity preferences, and pinned TLS", () => {
  const story = Story.make({ name: "quiet-results-and-pinned-tls" });

  it.effect("repaints a managed agent's result silently and alerts for its next approval", () => {
    const alice = Story.User.ref("user_quiet");
    const box = Story.Host.ref("env-quiet-1");
    const iphone = Story.Device.ios("ios-quiet-result", {
      pushToken: "push-quiet-result",
      pushToStartToken: "pts-quiet-result",
    });
    const pushOnly = Story.Device.ios("ios-quiet-push-only", {
      pushToken: "push-quiet-push-only",
      preferences: { liveActivitiesEnabled: false },
    });
    const pixel = Story.Device.android("android-quiet-result", { pushToken: "fcm-quiet-result" });

    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      [iphone, pushOnly, pixel].flatMap((device) => [
        Story.User.registerDevice(alice, device),
        Story.ok(),
      ]),
      Story.User.registerLiveActivity(alice, iphone, "la-quiet-result"),
      Story.ok(),
      Story.Host.publishActivity(box, "thread-1"),
      Story.ok(),
      Story.drainApns(),
      Story.drainFcm(),
      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),

      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "thread-1", { phase: "completed", suppressAlert: true }),
      Story.ok(),
      Story.drainApns(),
      Story.drainFcm(),
      Story.expect("the result repaints without an alert", ({ ctx }) => {
        expect(ctx.http.apnsRequests.map((request) => request.url)).toEqual([
          expect.stringContaining("la-quiet-result"),
        ]);
        expect(apnsPushes(ctx.http.apnsRequests)[0]?.alert).toBeUndefined();
        const messages = fcmMessages(ctx.http.fcmRequests);
        expect(messages).toHaveLength(1);
        expect(messages[0]?.alert_id).toBeUndefined();
      }),

      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),
      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "thread-1", { phase: "waiting_for_approval" }),
      Story.ok(),
      Story.drainApns(),
      Story.drainFcm(),
      Story.expect("the next approval alerts once on each device", ({ ctx }) => {
        expect(apnsPushes(ctx.http.apnsRequests).filter((aps) => aps.alert)).toHaveLength(2);
        expect(
          fcmMessages(ctx.http.fcmRequests)
            .filter((data) => data.alert_id !== undefined)
            .map((data) => data.alert_path),
        ).toEqual(["/threads/thread-1"]);
      }),

      // The clock stays put, so only `suppressAlert` tells the queued alert it is out of date.
      Story.External.clearRecorded("apns"),
      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "thread-1", { phase: "completed" }),
      Story.ok(),
      Story.expect("a completion alert is queued", ({ ctx }) => {
        expect(ctx.queues.apnsJobs.length).toBeGreaterThan(0);
      }),
      Story.Host.publishActivity(box, "thread-1", { phase: "completed", suppressAlert: true }),
      Story.ok(),
      Story.drainApns(),
      Story.expect("the queued alert is dropped once the result goes quiet", ({ ctx }) => {
        expect(apnsPushes(ctx.http.apnsRequests).filter((aps) => aps.alert)).toEqual([]);
      }),
    );
  });

  it.effect("changes the Live Activity preference only on the matching active link", () => {
    const matching = { userId: "user-1", environmentId: "env-1", environmentPublicKey: "key-1" };
    const revoked = { ...matching, environmentId: "revoked-env" };
    const timestamp = "2026-01-01T00:00:00.000Z";

    return story(
      Story.expect("other users, hosts, keys, and revoked links keep their preference", ({ ctx }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            ctx.db.insert(RelaySchema.relayEnvironmentLinks).values(
              [
                matching,
                { ...matching, userId: "user-2" },
                { ...matching, environmentId: "env-2" },
                { ...matching, userId: "user-3", environmentPublicKey: "key-2" },
                { ...revoked, revokedAt: timestamp },
              ].map((row) => ({
                ...row,
                endpointHttpBaseUrl: "https://environment.test",
                endpointWsBaseUrl: "wss://environment.test",
                endpointProviderKind: "cloudflare_tunnel" as const,
                createdAt: timestamp,
                updatedAt: timestamp,
              })),
            ),
          );
          const disable = (link: typeof matching) =>
            ctx.run(
              Effect.flatMap(EnvironmentLinks.EnvironmentLinks, (links) =>
                links.updateLiveActivityPreference({ ...link, liveActivitiesEnabled: false }),
              ),
            );
          expect(yield* disable(matching)).toBe(true);
          expect(yield* disable({ ...matching, environmentPublicKey: "key-2" })).toBe(false);
          expect(yield* disable(revoked)).toBe(false);

          const rows = yield* Effect.promise(() =>
            ctx.db.select().from(RelaySchema.relayEnvironmentLinks),
          );
          expect(
            rows
              .filter((row) => !row.liveActivitiesEnabled)
              .map(({ userId, environmentId }) => ({ userId, environmentId })),
          ).toEqual([{ userId: matching.userId, environmentId: matching.environmentId }]);
        }),
      ),
    );
  });

  it.effect(
    "narrows a pinned TLS tunnel to its carrier route and never brokers requests to it",
    () => {
      const alice = Story.User.ref("user_pinned");
      const box = Story.Host.ref("env-pinned-1");
      const dpop = Story.Dpop.ref("pinned-mobile");
      const origin = { localHttpHost: "127.0.0.1", localHttpPort: 8773 };
      const pinnedOrigin: RelayManagedEndpointOrigin = { ...origin, transport: "pinned_tls" };
      const carrierOnly = (hostname: string) => [
        { hostname, path: "^/api/t3-connect/tls$", service: "http://127.0.0.1:8773" },
        { service: "http_status:404" },
      ];
      const tunnelOf = (state: Story.StoryState) => {
        const linked = state.getLinkedHost(box);
        const tunnel = state.ctx.cloudflare.tunnels.get(linked.tunnelId ?? "");
        if (!tunnel) throw new Error("The host has no tunnel.");
        return { linked, tunnel };
      };

      return story(
        Story.User.link(alice, box, { origin }),
        Story.expect("the first link routes every path", (state) => {
          const { linked, tunnel } = tunnelOf(state);
          expect(tunnel.ingress).toEqual([
            { hostname: linked.hostname, service: "http://127.0.0.1:8773" },
            { service: "http_status:404" },
          ]);
        }),

        Story.User.link(alice, box, { origin: pinnedOrigin }),
        Story.ok({ endpointRuntime: { transport: "pinned_tls" } }),
        Story.expect("the pinned link routes only the carrier", (state) => {
          const { linked, tunnel } = tunnelOf(state);
          expect(tunnel.ingress).toEqual(carrierOnly(linked.hostname));
        }),
        Story.User.listEnvironments(alice),
        Story.response("the client learns the transport", (res) => {
          expect(res.body).toMatchObject({
            environments: [{ environmentId: box.id, transport: "pinned_tls" }],
          });
        }),

        Story.expect("reconciling restores a drifted fallback route", (state) =>
          Effect.gen(function* () {
            const { linked, tunnel } = tunnelOf(state);
            tunnel.ingress = [
              ...carrierOnly(linked.hostname).slice(0, 1),
              { service: "http://127.0.0.1:3773" },
            ];
            const result = yield* state.ctx.run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.reconcileOrigin({
                  userId: alice.userId,
                  environmentId: box.id,
                  tunnelId: tunnel.id,
                  endpoint: linked.endpoint,
                  origin: pinnedOrigin,
                }),
              ),
            );
            expect(result).toBe("ready");
            expect(tunnel.ingress).toEqual(carrierOnly(linked.hostname));
          }),
        ),

        // The fake host would answer, so a 403 proves the relay refused before calling it.
        Story.User.checkStatus(alice, box, { dpop }),
        Story.status(403, { reason: "endpoint_provider_not_managed" }),
        Story.User.connect(alice, box, { dpop }),
        Story.status(403, { reason: "endpoint_provider_not_managed" }),
      );
    },
  );
});
