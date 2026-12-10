// @effect-diagnostics nodeBuiltinImport:off -- Uses node:http2 for APNs HTTP/2 and node:crypto for JWT assertions.
// @effect-diagnostics globalDate:off -- Push token JWT caches, activity TTLs, and notification freshness use wall-clock time.
// @effect-diagnostics globalFetch:off -- FCM OAuth2 and message delivery use fetch against Google endpoints.
import { TrimmedNonEmptyString } from "@t3tools/contracts";

type NonEmptyString = typeof TrimmedNonEmptyString.Type;
import {
  type RelayAgentActivityAggregateRow,
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityPublishRequest,
  type RelayAgentActivitySnapshotResponse,
  type RelayAgentActivityState,
  type RelayAgentAwarenessPlatform,
  type RelayAgentAwarenessPreferences,
  type RelayApnsEnvironment,
  type RelayClientDeviceRecord,
  type RelayDeliveryResult,
  type RelayDeviceRegistrationRequest,
  type RelayListDevicesResponse,
  type RelayLiveActivityRegistrationRequest,
  type RelayOkResponse,
  type RelayPublishResponse,
  RelayAgentActivityPublishProofPayload as RelayAgentActivityPublishProofPayloadSchema,
} from "@t3tools/contracts/relay";
import { RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Schema from "effect/Schema";
import * as jose from "jose";
import * as NodeHttp2 from "node:http2";

import type { ConnectConfig } from "../config.ts";
import type { ConnectDatabase, MobileDeviceRow } from "../db.ts";
import { ConnectServiceError } from "./EnvironmentService.ts";
import type { RelayCrypto } from "./RelayCrypto.ts";

const RUNNING_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
const TERMINAL_DISPLAY_TTL_MS = 15 * 60 * 1_000;
const TERMINAL_NOTIFICATION_FRESHNESS_MS = 2 * 60 * 1_000;
const MAX_ACTIVITY_ROWS = 5;
const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_DEEP_LINK_LENGTH = 512;
const STALE_AFTER_SECONDS = 60 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;

export interface ApnsPushDispatch {
  readonly pushType: "liveactivity" | "alert";
  readonly topic: string;
  readonly token: string;
  readonly sandbox: boolean;
  readonly priority: "5" | "10";
  readonly payload: Record<string, unknown>;
}

export interface ApnsDispatchResult {
  readonly ok: boolean;
  readonly status: number;
  readonly reason: string | null;
  readonly apnsId: string | null;
}

export interface FcmDispatchInput {
  readonly token: string;
  readonly packageName: string | null;
  readonly data: Readonly<Record<string, string>>;
  readonly alert: boolean;
}

export interface PushTransport {
  readonly sendApns?: (dispatch: ApnsPushDispatch) => Promise<ApnsDispatchResult>;
  readonly sendFcm?: (dispatch: FcmDispatchInput) => Promise<{ readonly unregistered: boolean }>;
}

const PERMANENT_APNS_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);

const decodePublishProofPayload = Schema.decodeUnknownOption(
  RelayAgentActivityPublishProofPayloadSchema,
);

function isTerminalPhase(phase: RelayAgentActivityState["phase"]): boolean {
  return phase === "completed" || phase === "failed";
}

function phasePriority(phase: RelayAgentActivityState["phase"]): number {
  switch (phase) {
    case "waiting_for_approval":
    case "waiting_for_input":
      return 0;
    case "running":
      return 1;
    case "starting":
      return 2;
    case "stale":
      return 3;
    case "completed":
    case "failed":
      return 4;
  }
}

function statusForPhase(phase: RelayAgentActivityState["phase"]): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function activityExpiresAtMs(state: Pick<RelayAgentActivityState, "phase" | "updatedAt">): number {
  const updatedAtMs = Date.parse(state.updatedAt);
  if (Number.isNaN(updatedAtMs)) return Number.NaN;
  const ttlMs =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_ROW_TTL_MS
      : WAITING_ROW_TTL_MS;
  return updatedAtMs + ttlMs;
}

function isExpiredActivity(state: RelayAgentActivityState, nowMs: number): boolean {
  const expiresAt = activityExpiresAtMs(state);
  return !Number.isFinite(expiresAt) || nowMs > expiresAt;
}

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 3).trimEnd()}...`;
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

function toAggregateRow(state: RelayAgentActivityState): RelayAgentActivityAggregateRow {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: truncateText(state.projectTitle, MAX_SUMMARY_TEXT_LENGTH) as NonEmptyString,
    threadTitle: truncateText(state.threadTitle, MAX_SUMMARY_TEXT_LENGTH) as NonEmptyString,
    modelTitle: truncateText(state.modelTitle, MAX_SUMMARY_TEXT_LENGTH) as NonEmptyString,
    phase: state.phase,
    status: statusForPhase(state.phase) as NonEmptyString,
    updatedAt: state.updatedAt,
    deepLink: sanitizeDeepLink(state.deepLink) as NonEmptyString,
  };
}

function makeAggregateState(input: {
  readonly activeStates: ReadonlyArray<RelayAgentActivityState>;
  readonly terminalState: RelayAgentActivityState | null;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const active = input.activeStates
    .filter((s) => !isTerminalPhase(s.phase) && !isExpiredActivity(s, input.nowMs))
    .sort((a, b) => {
      const diff = phasePriority(a.phase) - phasePriority(b.phase);
      return diff !== 0 ? diff : b.updatedAt.localeCompare(a.updatedAt);
    });

  if (active.length === 0) {
    if (input.terminalState) {
      return {
        title: "T3 Code" as NonEmptyString,
        subtitle: (input.terminalState.phase === "failed"
          ? "Agent work failed"
          : "Agent work completed") as NonEmptyString,
        activeCount: 0,
        updatedAt: input.terminalState.updatedAt,
        activities: [toAggregateRow(input.terminalState)],
      };
    }
    const recentTerminal = input.activeStates
      .filter((s) => {
        if (!isTerminalPhase(s.phase)) return false;
        const ms = Date.parse(s.updatedAt);
        return Number.isFinite(ms) && input.nowMs - ms <= TERMINAL_DISPLAY_TTL_MS;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const newest = recentTerminal[0];
    if (!newest) return null;
    return {
      title: "T3 Code" as NonEmptyString,
      subtitle: (newest.phase === "failed"
        ? "Agent work failed"
        : "Agent work completed") as NonEmptyString,
      activeCount: 0,
      updatedAt: newest.updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(toAggregateRow),
    };
  }

  const attentionCount = active.filter(
    (s) => s.phase === "waiting_for_approval" || s.phase === "waiting_for_input",
  ).length;
  return {
    title: "T3 Code" as NonEmptyString,
    subtitle: (attentionCount > 0
      ? `${active.length} active · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention`
      : `${active.length} active agent${active.length === 1 ? "" : "s"}`) as NonEmptyString,
    activeCount: active.length,
    updatedAt: active[0]!.updatedAt,
    activities: active.slice(0, MAX_ACTIVITY_ROWS).map(toAggregateRow),
  };
}

function alertAllowedForPhase(
  preferences: RelayAgentAwarenessPreferences | null,
  phase: string,
): boolean {
  if (!preferences) return true;
  if (!preferences.notificationsEnabled) return false;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    default:
      return false;
  }
}

function shouldAlertState(
  state: RelayAgentActivityState,
  preferences: RelayAgentAwarenessPreferences | null,
  nowMs: number,
): boolean {
  if (state.suppressAlert || !alertAllowedForPhase(preferences, state.phase)) return false;
  if (!isTerminalPhase(state.phase)) return true;
  const updatedMs = Date.parse(state.updatedAt);
  return Number.isFinite(updatedMs) && nowMs - updatedMs <= TERMINAL_NOTIFICATION_FRESHNESS_MS;
}

function parsePreferences(raw: string | null): RelayAgentAwarenessPreferences | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RelayAgentAwarenessPreferences;
  } catch {
    return null;
  }
}

function deviceRecordFromRow(row: MobileDeviceRow): RelayClientDeviceRecord {
  const prefs = parsePreferences(row.preferences_json) ?? {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  };
  return {
    deviceId: row.device_id as NonEmptyString,
    label: (row.device_name ?? `${row.platform} device`) as NonEmptyString,
    platform: row.platform as RelayAgentAwarenessPlatform,
    iosMajorVersion: row.ios_major_version,
    ...(row.platform === "android" ? { androidApiLevel: row.android_api_level } : {}),
    appVersion: row.app_version as NonEmptyString | null,
    notifications: {
      enabled: prefs.notificationsEnabled,
      notifyOnApproval: prefs.notifyOnApproval,
      notifyOnInput: prefs.notifyOnInput,
      notifyOnCompletion: prefs.notifyOnCompletion,
      notifyOnFailure: prefs.notifyOnFailure,
    },
    liveActivities: {
      enabled: prefs.liveActivitiesEnabled,
    },
    updatedAt: row.updated_at as NonEmptyString,
  };
}

function buildAndroidRecipientData(userId: string, deviceId: string, appVersion: string | null) {
  const readsHash =
    appVersion !== null &&
    parseSemver(appVersion) !== null &&
    compareSemverVersions(appVersion, "2.4.0") >= 0;
  return {
    device_id: deviceId,
    user_hash: hashTelemetryId(`${userId}:${deviceId}`),
    ...(readsHash ? {} : { user_id: userId }),
  };
}

function buildAndroidActivityData(aggregate: RelayAgentActivityAggregateState | null) {
  const rows = [...(aggregate?.activities ?? [])].sort(
    (a, b) => phasePriority(a.phase) - phasePriority(b.phase),
  );
  const activeCount = aggregate?.activeCount ?? 0;
  const attentionCount = rows.filter((row) => phasePriority(row.phase) === 0).length;
  const failed = rows.some((row) => row.phase === "failed");
  const clean = (value: string) => value.replace(/\s+/gu, " ").trim();
  const lines = rows.map((row) =>
    [row.status, clean(row.threadTitle), clean(row.projectTitle)].join("\t"),
  );
  const hero = rows[0];
  const title =
    activeCount > 0
      ? `${activeCount} active agent${activeCount === 1 ? "" : "s"}${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : ""}`
      : failed
        ? "Agent work failed"
        : "Agent work completed";
  const expiresAt = Math.max(
    0,
    ...rows.map((row) =>
      isTerminalPhase(row.phase)
        ? Date.parse(row.updatedAt) + TERMINAL_DISPLAY_TTL_MS
        : activityExpiresAtMs(row),
    ),
  );
  return {
    active: String(activeCount > 0),
    activity_chip: activeCount > 0 ? (attentionCount > 0 ? "Review" : "Active") : "",
    activity_title: title,
    activity_phase: hero?.phase ?? "",
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
    activity_body: hero
      ? `${hero.status}: ${clean(hero.threadTitle)} · ${clean(hero.projectTitle)}`
      : "",
    ...Object.fromEntries(lines.map((line, index) => [`activity_line_${index}`, line])),
    activity_path: rows[0]?.deepLink ?? "/",
    activity_expires_at: String(expiresAt),
  };
}

function fitFcmDataBudget(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  const encoder = new TextEncoder();
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (encoder.encode(JSON.stringify(data)).length > 3800) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    if (data[key]!.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const parts = key.startsWith("activity_line_") ? data[key]!.split("\t") : [data[key]!];
    const part = parts.length === 3 ? (parts[1]!.length > parts[2]!.length ? 1 : 2) : 0;
    const chars = Array.from(parts[part]!);
    if (chars.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    parts[part] = `${chars
      .slice(0, Math.floor(chars.length * 0.8))
      .join("")
      .trimEnd()}…`;
    data[key] = parts.join("\t");
  }
  return data;
}

export class PushService {
  private readonly config: ConnectConfig;
  private readonly db: ConnectDatabase;
  private readonly crypto: RelayCrypto;
  private readonly transport: PushTransport;

  private apnsJwtCache: { readonly token: string; readonly expiresAtMs: number } | null = null;
  private fcmAccessCache: { readonly token: string; readonly expiresAtMs: number } | null = null;

  constructor(options: {
    readonly config: ConnectConfig;
    readonly db: ConnectDatabase;
    readonly crypto: RelayCrypto;
    readonly transport?: PushTransport;
  }) {
    this.config = options.config;
    this.db = options.db;
    this.crypto = options.crypto;
    this.transport = options.transport ?? {};
  }

  registerDevice(userId: string, req: RelayDeviceRegistrationRequest): RelayOkResponse {
    const nowIso = new Date().toISOString();
    const existing = this.db.getMobileDevice(userId, req.deviceId);
    this.db.upsertMobileDevice({
      user_id: userId,
      device_id: req.deviceId,
      platform: req.platform,
      ios_major_version: req.iosMajorVersion ?? existing?.ios_major_version ?? null,
      android_api_level: req.androidApiLevel ?? existing?.android_api_level ?? null,
      push_token: req.pushToken ?? existing?.push_token ?? null,
      push_to_start_token: req.pushToStartToken ?? existing?.push_to_start_token ?? null,
      activity_push_token: existing?.activity_push_token ?? null,
      bundle_id: req.bundleId ?? existing?.bundle_id ?? null,
      aps_environment: req.apsEnvironment ?? existing?.aps_environment ?? null,
      app_version: req.appVersion ?? existing?.app_version ?? null,
      device_name: req.label,
      preferences_json: JSON.stringify(req.preferences),
      last_aggregate_json: existing?.last_aggregate_json ?? null,
      updated_at: nowIso,
    });
    return { ok: true };
  }

  registerLiveActivity(userId: string, req: RelayLiveActivityRegistrationRequest): RelayOkResponse {
    const nowIso = new Date().toISOString();
    const updated = this.db.setMobileDeviceActivityToken(
      userId,
      req.deviceId,
      req.activityPushToken,
      nowIso,
    );
    if (!updated) {
      this.db.upsertMobileDevice({
        user_id: userId,
        device_id: req.deviceId,
        platform: "ios",
        ios_major_version: 18,
        android_api_level: null,
        push_token: null,
        push_to_start_token: null,
        activity_push_token: req.activityPushToken,
        bundle_id: null,
        aps_environment: null,
        app_version: null,
        device_name: "iOS device",
        preferences_json: null,
        last_aggregate_json: null,
        updated_at: nowIso,
      });
    }
    return { ok: true };
  }

  unregisterDevice(userId: string, deviceId: string): RelayOkResponse {
    this.db.deleteMobileDevice(userId, deviceId);
    return { ok: true };
  }

  listDevicesV2(userId: string): RelayListDevicesResponse {
    const devices = this.db.listMobileDevicesForUser(userId).map(deviceRecordFromRow);
    return { devices };
  }

  listDevicesV1(userId: string) {
    const devices = this.db
      .listMobileDevicesForUser(userId)
      .filter((row) => row.platform === "ios")
      .map((row) => ({
        ...deviceRecordFromRow(row),
        platform: "ios" as const,
        iosMajorVersion: row.ios_major_version ?? 18,
      }));
    return { devices };
  }

  getAgentActivitySnapshot(userId: string): RelayAgentActivitySnapshotResponse {
    const activeStates = this.loadActiveStatesForUser(userId);
    const aggregate = makeAggregateState({
      activeStates,
      terminalState: null,
      nowMs: Date.now(),
    });
    return { aggregate };
  }

  private loadActiveStatesForUser(userId: string): Array<RelayAgentActivityState> {
    const rows = this.db.listAgentActivityForUser(userId);
    const states: Array<RelayAgentActivityState> = [];
    for (const row of rows) {
      try {
        states.push(JSON.parse(row.state_json) as RelayAgentActivityState);
      } catch {
        // Ignore malformed persisted activity rows.
      }
    }
    return states;
  }

  async publishAgentActivity(
    environmentId: string,
    environmentPublicKey: string,
    threadId: string,
    request: RelayAgentActivityPublishRequest,
  ): Promise<RelayPublishResponse> {
    const verified = await this.crypto.verifyEnvironmentJwt({
      token: request.proof,
      publicKeyPem: environmentPublicKey,
      typ: RELAY_ACTIVITY_PUBLISH_TYP,
      issuer: `t3-env:${environmentId}`,
      audience: this.config.publicUrl,
    });
    const decoded = verified ? decodePublishProofPayload(verified) : null;
    if (!decoded || decoded._tag === "None") {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "invalid_bearer",
      });
    }
    const payload: RelayAgentActivityPublishProofPayload = decoded.value;
    if (payload.environmentId !== environmentId || payload.threadId !== threadId) {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "not_authorized",
      });
    }
    const payloadStateJson = JSON.stringify(payload.state);
    const requestStateJson = JSON.stringify(request.state);
    if (payloadStateJson !== requestStateJson) {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "not_authorized",
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const state = request.state;
    if (state === null) {
      this.db.deleteAgentActivity(environmentId, threadId);
    } else {
      this.db.upsertAgentActivity({
        environment_id: environmentId,
        thread_id: threadId,
        state_json: JSON.stringify(state),
        updated_at: state.updatedAt ?? nowIso,
      });
    }

    const links = this.db.listEnvironmentLinksByEnvironment(environmentId);
    const deliveries: Array<RelayDeliveryResult> = [];

    for (const link of links) {
      if (link.notifications_enabled !== 1 && link.live_activities_enabled !== 1) continue;
      const targets = this.db.listMobileDevicesForUser(link.user_id);
      if (targets.length === 0) continue;

      const userStates = this.loadActiveStatesForUser(link.user_id);
      const terminalState = state && isTerminalPhase(state.phase) ? state : null;
      const aggregate = makeAggregateState({
        activeStates: userStates,
        terminalState,
        nowMs,
      });

      for (const target of targets) {
        const prefs = parsePreferences(target.preferences_json);
        if (target.platform === "android") {
          if (!target.push_token) continue;
          const canSendFcm = Boolean(this.transport.sendFcm || this.config.fcm);
          if (!canSendFcm) continue;

          const shouldAlert =
            state !== null &&
            link.notifications_enabled === 1 &&
            shouldAlertState(state, prefs, nowMs);
          const recipientData = buildAndroidRecipientData(
            link.user_id,
            target.device_id,
            target.app_version,
          );
          const activityData = buildAndroidActivityData(aggregate);
          const alertData =
            shouldAlert && state
              ? {
                  alert_id: JSON.stringify([
                    state.environmentId,
                    state.threadId,
                    state.phase,
                    state.updatedAt,
                  ]),
                  alert_group: JSON.stringify([state.environmentId, state.threadId]),
                  alert_title: truncateText(state.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
                  alert_body: truncateText(
                    `${statusForPhase(state.phase)}: ${state.projectTitle}`,
                    MAX_SUMMARY_TEXT_LENGTH,
                  ),
                  alert_path: sanitizeDeepLink(state.deepLink),
                }
              : {};
          const fcmData = fitFcmDataBudget({
            ...recipientData,
            ...activityData,
            ...alertData,
          });
          const fcmResult = await this.dispatchFcm({
            token: target.push_token,
            packageName: target.bundle_id,
            data: fcmData,
            alert: shouldAlert,
          });
          if (fcmResult.unregistered) {
            this.db.clearMobileDevicePushToken(link.user_id, target.device_id);
          }
          deliveries.push({
            deviceId: target.device_id as NonEmptyString,
            kind: "push_notification",
            ok: !fcmResult.unregistered,
            apnsStatus: null,
            apnsReason: fcmResult.unregistered ? "UNREGISTERED" : null,
            apnsId: null,
          });
          continue;
        }

        const canSendApns = Boolean(this.transport.sendApns || this.config.apns);
        if (!canSendApns) continue;

        const bundleId = target.bundle_id ?? this.config.apns?.bundleId ?? "com.t3tools.t3code";
        const sandbox =
          (target.aps_environment as RelayApnsEnvironment | null) === "sandbox" ||
          (this.config.apns?.useSandbox ?? false);
        const nowSec = Math.floor(nowMs / 1_000);

        if (
          link.live_activities_enabled === 1 &&
          (prefs?.liveActivitiesEnabled ?? true) &&
          target.activity_push_token &&
          aggregate
        ) {
          const isEnd = aggregate.activeCount === 0;
          const event = isEnd ? "end" : "update";
          const alertForRow = state && shouldAlertState(state, prefs, nowMs) ? state : null;
          const result = await this.dispatchApns({
            pushType: "liveactivity",
            topic: `${bundleId}.push-type.liveactivity`,
            token: target.activity_push_token,
            sandbox,
            priority: alertForRow || isEnd ? "10" : "5",
            payload: {
              aps: {
                timestamp: nowSec,
                event,
                "content-state": {
                  props: JSON.stringify(aggregate),
                },
                ...(isEnd
                  ? { "dismissal-date": nowSec + DISMISS_AFTER_SECONDS }
                  : { "stale-date": nowSec + STALE_AFTER_SECONDS }),
                ...(alertForRow
                  ? {
                      alert: {
                        title: truncateText(alertForRow.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
                        body: truncateText(
                          `${statusForPhase(alertForRow.phase)}: ${alertForRow.projectTitle}`,
                          MAX_SUMMARY_TEXT_LENGTH,
                        ),
                      },
                    }
                  : {}),
              },
            },
          });
          if (!result.ok && result.reason && PERMANENT_APNS_REASONS.has(result.reason)) {
            this.db.clearMobileDeviceActivityToken(link.user_id, target.device_id);
          }
          deliveries.push({
            deviceId: target.device_id as NonEmptyString,
            kind: isEnd ? "live_activity_end" : "live_activity_update",
            ok: result.ok,
            apnsStatus: result.status,
            apnsReason: result.reason,
            apnsId: result.apnsId,
          });
        }

        if (
          link.notifications_enabled === 1 &&
          target.push_token &&
          state &&
          shouldAlertState(state, prefs, nowMs)
        ) {
          const result = await this.dispatchApns({
            pushType: "alert",
            topic: bundleId,
            token: target.push_token,
            sandbox,
            priority: "10",
            payload: {
              aps: {
                alert: {
                  title: truncateText(state.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
                  body: truncateText(
                    `${statusForPhase(state.phase)}: ${state.projectTitle}`,
                    MAX_SUMMARY_TEXT_LENGTH,
                  ),
                },
                sound: "default",
                "thread-id": `${environmentId}/${threadId}`,
              },
              body: {
                environmentId,
                threadId,
                deepLink: sanitizeDeepLink(state.deepLink),
              },
            },
          });
          if (!result.ok && result.reason && PERMANENT_APNS_REASONS.has(result.reason)) {
            this.db.clearMobileDevicePushToken(link.user_id, target.device_id);
          }
          deliveries.push({
            deviceId: target.device_id as NonEmptyString,
            kind: "push_notification",
            ok: result.ok,
            apnsStatus: result.status,
            apnsReason: result.reason,
            apnsId: result.apnsId,
          });
        }
      }

      if (aggregate) {
        for (const target of targets) {
          this.db.updateMobileDeviceLastAggregate(
            link.user_id,
            target.device_id,
            JSON.stringify(aggregate),
            nowIso,
          );
        }
      }
    }

    return { ok: true, deliveries };
  }

  private async getApnsBearerJwt(): Promise<string> {
    const apns = this.config.apns!;
    const nowMs = Date.now();
    if (this.apnsJwtCache && nowMs < this.apnsJwtCache.expiresAtMs) {
      return this.apnsJwtCache.token;
    }
    const key = await jose.importPKCS8(apns.privateKeyPem, "ES256");
    const nowSec = Math.floor(nowMs / 1_000);
    const token = await new jose.SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: apns.keyId })
      .setIssuer(apns.teamId)
      .setIssuedAt(nowSec)
      .sign(key);
    this.apnsJwtCache = { token, expiresAtMs: nowMs + 50 * 60 * 1_000 };
    return token;
  }

  private async dispatchApns(dispatch: ApnsPushDispatch): Promise<ApnsDispatchResult> {
    if (this.transport.sendApns) {
      return this.transport.sendApns(dispatch);
    }
    const apns = this.config.apns;
    if (!apns) {
      return { ok: false, status: 500, reason: "apns_not_configured", apnsId: null };
    }
    try {
      const jwt = await this.getApnsBearerJwt();
      const authority = dispatch.sandbox
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com";
      const bodyJson = JSON.stringify(dispatch.payload);

      return await new Promise<ApnsDispatchResult>((resolve) => {
        const client = NodeHttp2.connect(authority);
        client.on("error", (err) => {
          client.close();
          resolve({ ok: false, status: 502, reason: err.message, apnsId: null });
        });
        const req = client.request({
          ":method": "POST",
          ":path": `/3/device/${encodeURIComponent(dispatch.token)}`,
          authorization: `bearer ${jwt}`,
          "apns-topic": dispatch.topic,
          "apns-push-type": dispatch.pushType,
          "apns-priority": dispatch.priority,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(bodyJson)),
        });
        let status = 500;
        let apnsId: string | null = null;
        const chunks: Array<Buffer> = [];
        req.on("response", (headers) => {
          const rawStatus = headers[":status"];
          status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 500);
          const rawId = headers["apns-id"];
          apnsId = typeof rawId === "string" ? rawId : null;
        });
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          client.close();
          if (status >= 200 && status < 300) {
            resolve({ ok: true, status, reason: null, apnsId });
            return;
          }
          let reason: string | null = null;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              reason?: unknown;
            };
            reason = typeof parsed.reason === "string" ? parsed.reason : null;
          } catch {
            reason = null;
          }
          resolve({ ok: false, status, reason, apnsId });
        });
        req.on("error", (err) => {
          client.close();
          resolve({ ok: false, status: 502, reason: err.message, apnsId: null });
        });
        req.end(bodyJson);
      });
    } catch (error) {
      return {
        ok: false,
        status: 500,
        reason: error instanceof Error ? error.message : String(error),
        apnsId: null,
      };
    }
  }

  private async getFcmAccessToken(): Promise<string> {
    const fcm = this.config.fcm!;
    const nowMs = Date.now();
    if (this.fcmAccessCache && nowMs < this.fcmAccessCache.expiresAtMs) {
      return this.fcmAccessCache.token;
    }
    const key = await jose.importPKCS8(fcm.privateKeyPem, "RS256");
    const nowSec = Math.floor(nowMs / 1_000);
    const assertion = await new jose.SignJWT({
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(fcm.clientEmail)
      .setSubject(fcm.clientEmail)
      .setAudience("https://oauth2.googleapis.com/token")
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 3600)
      .sign(key);

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    });
    if (!tokenRes.ok) {
      throw new Error(`Google OAuth token exchange failed (${tokenRes.status})`);
    }
    const parsed = (await tokenRes.json()) as { access_token?: unknown };
    if (typeof parsed.access_token !== "string") {
      throw new Error("Google OAuth response missing access_token");
    }
    this.fcmAccessCache = { token: parsed.access_token, expiresAtMs: nowMs + 50 * 60 * 1_000 };
    return parsed.access_token;
  }

  private async dispatchFcm(
    dispatch: FcmDispatchInput,
  ): Promise<{ readonly unregistered: boolean }> {
    if (this.transport.sendFcm) {
      return this.transport.sendFcm(dispatch);
    }
    const fcm = this.config.fcm;
    if (!fcm) {
      return { unregistered: false };
    }
    try {
      const accessToken = await this.getFcmAccessToken();
      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcm.projectId)}/messages:send`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token: dispatch.token,
              data: dispatch.data,
              android: {
                priority: "HIGH",
                ttl: "300s",
                ...(!dispatch.alert ? { collapse_key: "t3-agent-activity" } : {}),
                ...(dispatch.packageName ? { restricted_package_name: dispatch.packageName } : {}),
              },
            },
          }),
        },
      );
      if (res.ok) return { unregistered: false };
      if (res.status === 401) this.fcmAccessCache = null;
      const errBody = (await res.json().catch(() => null)) as {
        error?: { details?: ReadonlyArray<{ "@type"?: string; errorCode?: string }> };
      } | null;
      const unregistered =
        errBody?.error?.details?.some(
          (d) =>
            d["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
            d.errorCode === "UNREGISTERED",
        ) === true;
      return { unregistered };
    } catch {
      return { unregistered: false };
    }
  }
}
