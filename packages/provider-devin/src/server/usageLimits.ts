import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { resolveDevinDataDir } from "./usage.ts";

const EpochSeconds = Schema.Union([Schema.String, Schema.Number]);

const DevinUserStatusResponse = Schema.Struct({
  userStatus: Schema.Struct({
    userId: Schema.optional(Schema.String),
    teamId: Schema.optional(Schema.String),
    planStatus: Schema.optional(
      Schema.Struct({
        planInfo: Schema.optional(
          Schema.Struct({
            billingStrategy: Schema.optional(Schema.String),
            hideDailyQuota: Schema.optional(Schema.Boolean),
          }),
        ),
        dailyQuotaRemainingPercent: Schema.optional(Schema.Number),
        weeklyQuotaRemainingPercent: Schema.optional(Schema.Number),
        dailyQuotaResetAtUnix: Schema.optional(EpochSeconds),
        weeklyQuotaResetAtUnix: Schema.optional(EpochSeconds),
      }),
    ),
  }),
});

/** Plans that bill per credit have no allowance to show. */
export function devinUserStatusToLimits(
  { userStatus: { planStatus } }: typeof DevinUserStatusResponse.Type,
  checkedAt: string,
) {
  const windows: ServerProviderUsageWindow[] = [];
  const add = (
    window: Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "windowDurationMins">,
    remainingPercent: number | undefined,
    resetAtUnix: string | number | undefined,
  ) => {
    const reset = Number(resetAtUnix) > 0 ? DateTime.make(Number(resetAtUnix) * 1000) : undefined;
    if (reset === undefined || Option.isNone(reset)) return;
    windows.push({
      ...window,
      // The service omits zero values, so a spent allowance arrives as a reset time alone.
      usedPercent: clampPercent(100 - (remainingPercent ?? 0)),
      resetsAt: DateTime.formatIso(reset.value),
    });
  };
  if (planStatus?.planInfo?.billingStrategy === "BILLING_STRATEGY_QUOTA") {
    if (!planStatus.planInfo.hideDailyQuota) {
      add(
        { id: "daily", kind: "session", label: "Daily", windowDurationMins: 24 * 60 },
        planStatus.dailyQuotaRemainingPercent,
        planStatus.dailyQuotaResetAtUnix,
      );
    }
    add(
      { id: "weekly", kind: "weekly", label: "Weekly", windowDurationMins: 7 * 24 * 60 },
      planStatus.weeklyQuotaRemainingPercent,
      planStatus.weeklyQuotaResetAtUnix,
    );
  }
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

/** Devin writes its credentials as flat `key = "value"` lines. */
const credential = (toml: string, key: string) =>
  new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m").exec(toml)?.[1];

/** Reads the plan quota the way Devin's own clients do, with the sign-in saved by `devin auth login`. */
export const readDevinUsageLimits = Effect.fn("readDevinUsageLimits")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const client = yield* HttpClient.HttpClient;
    const credentials = yield* fileSystem
      .readFileString(path.join(yield* resolveDevinDataDir(environment), "credentials.toml"))
      .pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      );
    const apiKey = credential(credentials, "windsurf_api_key");
    const server = credential(credentials, "api_server_url")?.replace(/\/$/, "");
    if (!apiKey || !server?.startsWith("https://")) {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const response = yield* client
      .execute(
        HttpClientRequest.post(
          `${server}/exa.seat_management_pb.SeatManagementService/GetUserStatus`,
        ).pipe(
          HttpClientRequest.setHeader("connect-protocol-version", "1"),
          HttpClientRequest.bodyJsonUnsafe({
            metadata: {
              apiKey,
              ideName: "ccode",
              ideVersion: "1.0.0",
              extensionName: "ccode",
              extensionVersion: "1.0.0",
            },
          }),
        ),
      )
      .pipe(
        // The body carries the sign-in key, so it must not follow a redirect to another site.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
    const body = yield* HttpClientResponse.schemaBodyJson(DevinUserStatusResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    const { userId, teamId } = body.userStatus;
    return {
      ...devinUserStatusToLimits(body, checkedAt),
      ...(userId
        ? {
            credentialFingerprint: yield* digest.digestHex(
              Digest.sha256,
              new TextEncoder().encode(`devin:${userId}:${teamId ?? ""}`),
            ),
          }
        : {}),
    };
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Devin could not read usage limits.",
      }),
    ),
  );
});
