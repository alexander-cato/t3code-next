import { assert, describe, expect, it, vi } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { RelayManagedEndpointOrigin } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as LiveActivities from "../src/agentActivity/LiveActivities.ts";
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

  it.effect.each(["completed", "waiting_for_approval"] as const)(
    "repaints a renamed %s row only when it changes and rings again for a new event",
    (phase) => {
      const alice = Story.User.ref("user_rename");
      const box = Story.Host.ref("env-rename");
      const live = Story.Device.ios("rename-live", { pushToStartToken: "pts-rename" });
      const push = Story.Device.ios("rename-push", {
        preferences: { liveActivitiesEnabled: false },
      });
      const original = {
        phase,
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME)),
        threadTitle: "Build",
        projectTitle: "App",
      };
      const renamed =
        phase === "completed"
          ? { ...original, threadTitle: "Build release" }
          : { ...original, projectTitle: "App release" };
      const rings = (threadTitle: string) =>
        Story.expect("one alert per device with the current title", ({ ctx }) => {
          for (const token of ["la-rename", "apns-rename-push"]) {
            const requests = ctx.http.apnsRequests.filter((req) =>
              req.url.endsWith("/device/" + token),
            );
            expect(apnsPushes(requests)).toMatchObject([{ alert: { title: threadTitle } }]);
          }
        });
      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, live),
        Story.ok(),
        Story.User.registerDevice(alice, push),
        Story.ok(),
        Story.User.registerLiveActivity(alice, live, "la-rename"),
        Story.ok(),
        Story.Host.publishActivity(box, "thread"),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),
        Story.Host.publishActivity(box, "thread", { ...original, threadTitle: "Before rename" }),
        Story.ok(),
        Story.Host.publishActivity(box, "thread", original),
        Story.ok(),
        Story.drainApns(),
        rings(original.threadTitle),
        Story.External.clearRecorded("apns"),
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "thread", renamed),
        Story.ok(),
        Story.drainApns(),
        Story.expect("one silent card update with the new title", ({ ctx }) => {
          expect(ctx.http.apnsRequests).toHaveLength(1);
          const request = ctx.http.apnsRequests[0];
          assert.isDefined(request);
          expect(request.url).toContain("/device/la-rename");
          const { aps } = JSON.parse(request.bodyText) as {
            aps: { alert?: unknown; "content-state": { props: string } };
          };
          expect(aps.alert).toBeUndefined();
          expect(JSON.parse(aps["content-state"].props)).toMatchObject({ activities: [renamed] });
        }),
        Story.External.clearRecorded("apns"),
        Story.Host.publishActivity(box, "thread", renamed),
        Story.ok(),
        Story.drainApns(),
        Story.expect("unchanged content is not resent", ({ ctx }) => {
          expect(ctx.http.apnsRequests).toHaveLength(0);
        }),
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "thread", {
          phase,
          threadTitle: renamed.threadTitle,
          projectTitle: renamed.projectTitle,
        }),
        Story.ok(),
        Story.drainApns(),
        rings(renamed.threadTitle),
      );
    },
  );

  it.effect.each([
    { phase: "waiting_for_approval", order: "blocked first" },
    { phase: "waiting_for_approval", order: "second thread first" },
    { phase: "waiting_for_approval", order: "before target lookup" },
    { phase: "completed", order: "blocked first" },
    { phase: "completed", order: "second thread first" },
    { phase: "completed", order: "before target lookup" },
  ] as const)(
    "keeps the $phase alert independent of the refreshed card ($order)",
    ({ phase, order }) => {
      const alice = Story.User.ref("user_attention");
      const box = Story.Host.ref("env-attention");
      const live = Story.Device.ios("attention-live", { pushToStartToken: "pts-attention" });
      const title = phase === "completed" ? "Tests finished" : "Review changes";
      const publishB = Story.Host.publishActivity(box, "b", { threadTitle: title, phase });
      const interleaved = order === "before target lookup";
      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, live),
        Story.ok(),
        Story.User.registerLiveActivity(alice, live, "la-attention"),
        Story.ok(),
        Story.Host.publishActivity(box, "a"),
        Story.ok(),
        Story.Host.publishActivity(box, "b"),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "a", {
          threadTitle: "Blocked build",
          phase: "waiting_for_input",
          blockedRunId: RunId.make("denied"),
        }),
        Story.ok(),
        Story.advance("1 second"),
        interleaved
          ? Story.do("drain A after B is written but before B reads its delivery target", (state) =>
              Effect.gen(function* () {
                const { ctx } = state;
                const activities = yield* ctx.run(LiveActivities.LiveActivities);
                const lookup = activities.listDeliveryTargetsForEnvironment;
                const spy = vi
                  .spyOn(activities, "listDeliveryTargetsForEnvironment")
                  .mockImplementationOnce((input) =>
                    ctx.drainApnsQueue().pipe(
                      Effect.orDie,
                      Effect.andThen(() => lookup(input)),
                    ),
                  );
                try {
                  yield* publishB.run(state);
                  expect(spy).toHaveBeenCalledTimes(1);
                  expect(ctx.http.apnsRequests).toHaveLength(1);
                } finally {
                  spy.mockRestore();
                }
              }),
            )
          : publishB,
        Story.ok(),
        Story.do("deliver both jobs and redeliver the batch", ({ ctx }) => {
          const batch = ctx.queues.apnsJobs;
          expect(batch).toHaveLength(interleaved ? 1 : 2);
          if (order === "second thread first") batch.reverse();
          batch.push(...batch);
        }),
        Story.drainApns(),
        Story.expect("each alert rings once and each card shows both current states", ({ ctx }) => {
          const requests = ctx.http.apnsRequests.filter((req) =>
            req.url.endsWith("/device/la-attention"),
          );
          const titles = requests.map((request) => {
            const { aps } = JSON.parse(request.bodyText) as {
              aps: { alert?: { title: string }; "content-state": { props: string } };
            };
            expect(JSON.parse(aps["content-state"].props)).toMatchObject({
              activeCount: phase === "completed" ? 1 : 2,
              activities: expect.arrayContaining([
                expect.objectContaining({
                  threadId: "a",
                  phase: "waiting_for_input",
                  blockedRunId: "denied",
                }),
                expect.objectContaining({ threadId: "b", phase }),
              ]),
            });
            return aps.alert?.title;
          });
          expect(titles).toEqual(
            order === "second thread first" ? [title, "Blocked build"] : ["Blocked build", title],
          );
        }),
      );
    },
  );

  it.effect.each(["original first", "repaint first"] as const)(
    "keeps only the original blocked alert when restart precedes queue drain (%s)",
    (order) => {
      const alice = Story.User.ref("user_restore");
      const box = Story.Host.ref("env-restore");
      const live = Story.Device.ios("restore-live", { pushToStartToken: "pts-restore" });
      const push = Story.Device.ios("restore-push", {
        preferences: { liveActivitiesEnabled: false },
      });
      const blocked = { phase: "waiting_for_input" as const, blockedRunId: RunId.make("first") };
      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, live),
        Story.ok(),
        Story.User.registerDevice(alice, push),
        Story.ok(),
        Story.User.registerLiveActivity(alice, live, "la-restore"),
        Story.ok(),
        Story.Host.publishActivity(box, "parent"),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "parent", blocked),
        Story.ok(),
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "parent", { ...blocked, suppressAlert: true }),
        Story.ok(),
        Story.do("choose delivery order", ({ ctx }) => {
          expect(ctx.queues.apnsJobs).toHaveLength(3);
          if (order === "repaint first") ctx.queues.apnsJobs.reverse();
        }),
        Story.drainApns(),
        Story.expect("each device rang once", ({ ctx }) => {
          for (const token of ["la-restore", "apns-restore-push"]) {
            const requests = ctx.http.apnsRequests.filter((req) =>
              req.url.endsWith("/device/" + token),
            );
            expect(apnsPushes(requests).filter((aps) => aps.alert)).toHaveLength(1);
          }
        }),
        Story.External.clearRecorded("apns"),
        Story.Host.publishActivity(box, "parent", {
          ...blocked,
          blockedRunId: RunId.make("quiet-only"),
          suppressAlert: true,
        }),
        Story.ok(),
        Story.drainApns(),
        Story.expect("a quiet row by itself never rings", ({ ctx }) => {
          expect(apnsPushes(ctx.http.apnsRequests).filter((aps) => aps.alert)).toHaveLength(0);
        }),
      );
    },
  );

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

  it.effect("rings once for a finished run after the thread has moved on", () => {
    const alice = Story.User.ref("user_run_alert");
    const box = Story.Host.ref("env-run-alert");
    const withCard = Story.Device.ios("ios-card", {
      pushToken: "push-card",
      pushToStartToken: "pts-card",
    });
    const cardOnly = Story.Device.ios("ios-card-only", {
      pushToken: null,
      pushToStartToken: "pts-card-only",
    });
    const pushOnly = Story.Device.ios("ios-push", {
      pushToken: "push-plain",
      preferences: { liveActivitiesEnabled: false },
    });
    const noCompletions = Story.Device.ios("ios-no-completions", {
      pushToken: "push-no-completions",
      preferences: { liveActivitiesEnabled: false, notifyOnCompletion: false },
    });
    const pixel = Story.Device.android("android-run", { pushToken: "fcm-run" });
    const clear = [Story.External.clearRecorded("apns"), Story.External.clearRecorded("fcm")];
    const drain = [Story.drainApns(), Story.drainFcm({ retried: 0 })];
    const notify = { runId: "run-1", result: "notify", title: "Two checks failed" } as const;
    const ringing = (ctx: {
      readonly http: {
        readonly apnsRequests: ReadonlyArray<{ readonly url: string; readonly bodyText: string }>;
        readonly fcmRequests: ReadonlyArray<{ readonly bodyText: string }>;
      };
    }) => [
      ...ctx.http.apnsRequests
        .filter((request) => apnsPushes([request])[0]?.alert)
        .map((request) => request.url.split("/").at(-1)),
      ...fcmMessages(ctx.http.fcmRequests).flatMap((data) =>
        data.alert_id === undefined ? [] : ["fcm-run"],
      ),
    ];

    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      [withCard, cardOnly, pushOnly, noCompletions, pixel].flatMap((device) => [
        Story.User.registerDevice(alice, device),
        Story.ok(),
      ]),
      Story.User.registerLiveActivity(alice, withCard, "la-card"),
      Story.ok(),
      Story.User.registerLiveActivity(alice, cardOnly, "la-card-only"),
      Story.ok(),
      Story.Host.publishActivity(box, "thread-1"),
      Story.response("an ordinary publish says the relay takes run alerts", (res) => {
        expect(res.body).toMatchObject({ acceptedAlertRunId: null });
      }),
      ...drain,
      ...clear,

      Story.Host.publishActivity(box, "thread-1", {
        alert: notify,
        overrideBodyAlert: {
          ...notify,
          runId: RunId.make("run-1"),
          title: "Changed on the way",
          completedAt: "2026-07-01T12:00:00.000Z",
          threadTitle: "Ship feature",
          projectTitle: "T3 Code",
          deepLink: "/threads/thread-1",
        },
      }),
      Story.status(401),

      // The response is lost, so the host sends the same alert again. Nothing is delivered until
      // the run's quiet result, a queued run and that run's own completion have replaced the row.
      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "thread-1", {
        phase: "completed",
        alert: notify,
        captureAs: "alert",
      }),
      Story.response("the alert is accepted by run", (res) => {
        expect(res.body).toMatchObject({ acceptedAlertRunId: "run-1" });
      }),
      Story.Host.replayActivity("alert"),
      Story.status(401, { reason: "replayed_nonce" }),
      Story.expect("the alert leaves the thread's stored state alone", ({ ctx }) =>
        Effect.promise(() => ctx.db.select().from(RelaySchema.relayAgentActivityRows)).pipe(
          Effect.map((rows) => {
            expect(rows.map((row) => row.stateJson?.phase)).toEqual(["running"]);
          }),
        ),
      ),
      Story.Host.publishActivity(box, "thread-1", { phase: "completed", alert: notify }),
      Story.ok(),
      Story.Host.publishActivity(box, "thread-1", { phase: "completed", suppressAlert: true }),
      Story.ok(),
      Story.advance("10 seconds"),
      Story.Host.publishActivity(box, "thread-1", { phase: "running" }),
      Story.ok(),
      Story.advance("10 seconds"),
      ...drain,
      Story.expect("each device that wants completions rings once", ({ ctx }) => {
        // Android gets the repeat too, and its app drops an alert id it has already shown.
        expect([...new Set(ringing(ctx))].toSorted()).toEqual([
          "fcm-run",
          "la-card-only",
          "push-card",
          "push-plain",
        ]);
        expect(ringing(ctx).filter((token) => token !== "fcm-run")).toHaveLength(3);
        const push = ctx.http.apnsRequests.find((request) => request.url.endsWith("push-plain"));
        expect(apnsPushes(push ? [push] : [])[0]?.alert).toEqual({
          title: "Ship feature",
          body: "Two checks failed",
        });
        const android = fcmMessages(ctx.http.fcmRequests).filter((data) => data.alert_id);
        expect(new Set(android.map((data) => data.alert_id)).size).toBe(1);
        expect(android[0]).toMatchObject({
          alert_body: "Two checks failed",
          activity_active_count: "1",
        });
      }),

      ...clear,
      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "thread-1", {
        phase: "completed",
        alert: { runId: "run-2", result: "silent" },
      }),
      Story.response("a silent result is accepted", (res) => {
        expect(res.body).toMatchObject({ acceptedAlertRunId: "run-2", deliveries: [] });
      }),
      Story.Host.publishActivity(box, "thread-1", { phase: "completed", suppressAlert: true }),
      Story.ok(),
      ...drain,
      Story.expect("a silent run rings nothing", ({ ctx }) => {
        expect(ringing(ctx)).toEqual([]);
      }),

      // Two failures wait together; the host was offline for the first one.
      ...clear,
      Story.advance("20 minutes"),
      Story.Host.publishActivity(box, "thread-1", {
        alert: { runId: "run-3", result: "failed", completedAt: "2026-07-01T11:00:00.000Z" },
      }),
      Story.ok(),
      Story.Host.publishActivity(box, "thread-1", { alert: { runId: "run-4", result: "failed" } }),
      Story.ok(),
      Story.Host.publishActivity(box, "thread-1", { alert: { runId: "run-5", result: "failed" } }),
      Story.ok(),
      ...drain,
      Story.expect("each recent failure rings and the hour-old one does not", ({ ctx }) => {
        expect(ringing(ctx).filter((token) => token === "push-no-completions")).toHaveLength(2);
        expect(ringing(ctx).filter((token) => token === "push-plain")).toHaveLength(2);
        expect(ringing(ctx).filter((token) => token === "fcm-run")).toHaveLength(2);
        // Android drops a group's late push, and these two can arrive in either order.
        const android = fcmMessages(ctx.http.fcmRequests).filter((data) => data.alert_id);
        expect(new Set(android.map((data) => data.alert_group)).size).toBe(2);
      }),

      ...clear,
      Story.Host.publishActivity(box, "thread-1", { alert: { runId: "run-6", result: "failed" } }),
      Story.ok(),
      Story.do("the user mutes the host before delivery", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db.update(RelaySchema.relayEnvironmentLinks).set({ notificationsEnabled: false }),
        ),
      ),
      ...drain,
      Story.expect("a muted host no longer rings", ({ ctx }) => {
        expect(ringing(ctx)).toEqual([]);
      }),
    );
  });

  it.effect("does not show a host unlinked while a run alert waited", () => {
    const alice = Story.User.ref("user_unlinked_card");
    const box = Story.Host.ref("env-alerting");
    const other = Story.Host.ref("env-unlinked");
    const cardOnly = Story.Device.ios("ios-unlinked-card", {
      pushToken: null,
      pushToStartToken: "pts-unlinked-card",
    });
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.link(alice, other, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, cardOnly),
      Story.ok(),
      Story.User.registerLiveActivity(alice, cardOnly, "la-unlinked-card"),
      Story.ok(),
      Story.Host.publishActivity(other, "private-thread"),
      Story.ok(),
      Story.drainApns(),
      Story.External.clearRecorded("apns"),
      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "thread-1", { alert: { runId: "run-1", result: "failed" } }),
      Story.expect("the alert waits with the other host's card", ({ ctx }) => {
        expect(ctx.queues.apnsJobs).toHaveLength(1);
      }),
      Story.User.unlink(alice, other),
      Story.ok(),
      Story.drainApns(),
      Story.expect("nothing shows the unlinked host", ({ ctx }) => {
        expect(ctx.http.apnsRequests.map((request) => request.bodyText).join()).not.toContain(
          "private-thread",
        );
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
