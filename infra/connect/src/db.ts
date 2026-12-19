// oxlint-disable effecttsgo/node-builtin-import -- Uses Node built-in node:sqlite and node:fs for zero-dependency persistence.
import { oidcSubjectAccountId } from "@t3tools/shared/oidc";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export interface ServerKeyRow {
  readonly purpose: string;
  readonly kid: string;
  readonly private_key_pem: string;
  readonly public_key_pem: string;
  readonly created_at: string;
}

export interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly password_hash: string;
  readonly created_at: string;
}

export interface InviteRow {
  readonly token_hash: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly used_at: string | null;
}

export interface OidcSessionRow {
  readonly id_hash: string;
  readonly user_id: string;
  readonly created_at: string;
  readonly expires_at: string;
}

export interface OidcAuthCodeRow {
  readonly code_hash: string;
  readonly user_id: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly code_challenge: string;
  readonly scope: string;
  readonly nonce: string | null;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

export interface OidcRefreshTokenRow {
  readonly token_hash: string;
  readonly family_id: string;
  readonly user_id: string;
  readonly client_id: string;
  readonly scope: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
  readonly replaced_by_hash: string | null;
}

export interface OidcDeviceCodeRow {
  readonly device_code_hash: string;
  readonly user_code: string;
  readonly client_id: string;
  readonly scope: string;
  readonly user_id: string | null;
  readonly status: string;
  readonly expires_at: string;
  readonly interval_sec: number;
}

export interface LinkChallengeRow {
  readonly challenge: string;
  readonly user_id: string;
  readonly notifications_enabled: number;
  readonly live_activities_enabled: number;
  readonly managed_tunnels_enabled: number;
  readonly provider_kind: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

export interface EnvironmentLinkRow {
  readonly user_id: string;
  readonly environment_id: string;
  readonly environment_public_key: string;
  readonly credential_hash: string;
  readonly label: string;
  readonly http_base_url: string;
  readonly ws_base_url: string;
  readonly provider_kind: string;
  readonly notifications_enabled: number;
  readonly live_activities_enabled: number;
  readonly hold_webhooks_while_offline: number;
  readonly linked_at: string;
}

export interface ManagedEndpointAllocationRow {
  readonly environment_id: string;
  readonly endpoint_key: string;
  readonly tunnel_id: string;
  readonly tunnel_name: string;
  readonly hostname: string;
  readonly connector_token_hash: string | null;
  readonly origin_json: string | null;
  readonly ready_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MobileDeviceRow {
  readonly user_id: string;
  readonly device_id: string;
  readonly platform: string;
  readonly ios_major_version: number | null;
  readonly android_api_level: number | null;
  readonly push_token: string | null;
  readonly push_to_start_token: string | null;
  readonly activity_push_token: string | null;
  readonly bundle_id: string | null;
  readonly aps_environment: string | null;
  readonly app_version: string | null;
  readonly device_name: string | null;
  readonly preferences_json: string | null;
  readonly last_aggregate_json: string | null;
  readonly updated_at: string;
}

export interface AgentActivityRow {
  readonly environment_id: string;
  readonly thread_id: string;
  readonly state_json: string;
  readonly updated_at: string;
}

export interface HeldHookRow {
  readonly id: string;
  readonly environment_id: string;
  readonly endpoint_key: string;
  readonly raw_hook_id: string;
  readonly raw_token: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: Uint8Array;
  readonly received_at: string;
  readonly attempts: number;
  readonly next_attempt_at: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS server_keys (
  purpose TEXT PRIMARY KEY,
  kid TEXT NOT NULL,
  private_key_pem TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS oidc_sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS oidc_auth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  nonce TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS oidc_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  replaced_by_hash TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_oidc_refresh_family ON oidc_refresh_tokens(family_id);

CREATE TABLE IF NOT EXISTS oidc_device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT UNIQUE NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  user_id TEXT,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  interval_sec INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dpop_jtis (
  jti TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS link_challenges (
  challenge TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  notifications_enabled INTEGER NOT NULL,
  live_activities_enabled INTEGER NOT NULL,
  managed_tunnels_enabled INTEGER NOT NULL,
  provider_kind TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE TABLE IF NOT EXISTS environment_links (
  user_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  environment_public_key TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT 'Environment',
  http_base_url TEXT NOT NULL,
  ws_base_url TEXT NOT NULL,
  provider_kind TEXT NOT NULL,
  notifications_enabled INTEGER NOT NULL,
  live_activities_enabled INTEGER NOT NULL,
  hold_webhooks_while_offline INTEGER NOT NULL DEFAULT 0,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (user_id, environment_id)
);
CREATE INDEX IF NOT EXISTS idx_env_links_env ON environment_links(environment_id);

CREATE TABLE IF NOT EXISTS managed_endpoint_allocations (
  environment_id TEXT PRIMARY KEY,
  endpoint_key TEXT UNIQUE NOT NULL,
  tunnel_id TEXT UNIQUE NOT NULL,
  tunnel_name TEXT NOT NULL,
  hostname TEXT UNIQUE NOT NULL,
  connector_token_hash TEXT,
  origin_json TEXT,
  ready_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_allocations_endpoint_key ON managed_endpoint_allocations(endpoint_key);
CREATE INDEX IF NOT EXISTS idx_allocations_hostname ON managed_endpoint_allocations(hostname);

CREATE TABLE IF NOT EXISTS mobile_devices (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  ios_major_version INTEGER,
  android_api_level INTEGER,
  push_token TEXT,
  push_to_start_token TEXT,
  activity_push_token TEXT,
  bundle_id TEXT,
  aps_environment TEXT,
  app_version TEXT,
  device_name TEXT,
  preferences_json TEXT,
  last_aggregate_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS agent_activity_rows (
  environment_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (environment_id, thread_id)
);

CREATE TABLE IF NOT EXISTS held_hooks (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  endpoint_key TEXT NOT NULL,
  raw_hook_id TEXT NOT NULL,
  raw_token TEXT NOT NULL,
  method TEXT NOT NULL,
  query TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  body BLOB NOT NULL,
  received_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_held_hooks_env ON held_hooks(environment_id, received_at);
`;

export class ConnectDatabase {
  readonly raw: NodeSqlite.DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    this.raw = new NodeSqlite.DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.raw.exec("PRAGMA journal_mode = WAL;");
    }
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.raw.exec("PRAGMA busy_timeout = 5000;");
    this.raw.exec(SCHEMA_SQL);
  }

  close(): void {
    this.raw.close();
  }

  transaction<T>(fn: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.raw.exec("COMMIT;");
      return result;
    } catch (error) {
      this.raw.exec("ROLLBACK;");
      throw error;
    }
  }

  getServerKey(purpose: string): ServerKeyRow | undefined {
    return this.raw
      .prepare(
        "SELECT purpose, kid, private_key_pem, public_key_pem, created_at FROM server_keys WHERE purpose = ?",
      )
      .get(purpose) as ServerKeyRow | undefined;
  }

  insertServerKey(row: ServerKeyRow): void {
    this.raw
      .prepare(
        `INSERT INTO server_keys (purpose, kid, private_key_pem, public_key_pem, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.purpose, row.kid, row.private_key_pem, row.public_key_pem, row.created_at);
  }

  createUser(user: UserRow): void {
    this.raw
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(user.id, user.email.toLowerCase(), user.name, user.password_hash, user.created_at);
  }

  findUserByEmail(email: string): UserRow | undefined {
    return this.raw
      .prepare("SELECT id, email, name, password_hash, created_at FROM users WHERE email = ?")
      .get(email.toLowerCase()) as UserRow | undefined;
  }

  findUserById(id: string): UserRow | undefined {
    return this.raw
      .prepare("SELECT id, email, name, password_hash, created_at FROM users WHERE id = ?")
      .get(id) as UserRow | undefined;
  }

  listUsers(): ReadonlyArray<UserRow> {
    return this.raw
      .prepare(
        "SELECT id, email, name, password_hash, created_at FROM users ORDER BY created_at ASC",
      )
      .all() as unknown as ReadonlyArray<UserRow>;
  }

  updateUserPassword(email: string, passwordHash: string): boolean {
    const result = this.raw
      .prepare("UPDATE users SET password_hash = ? WHERE email = ?")
      .run(passwordHash, email.toLowerCase());
    return Number(result.changes) > 0;
  }

  deleteUserByEmail(email: string, issuer: string, nowIso: string): boolean {
    return this.transaction(() => {
      const user = this.findUserByEmail(email);
      if (!user) return false;
      const accountId = oidcSubjectAccountId(issuer, user.id);
      const links = this.listEnvironmentLinksForUser(accountId);
      this.raw.prepare("DELETE FROM environment_links WHERE user_id = ?").run(accountId);
      for (const link of links) {
        this.clearUnownedAllocationConnector(link.environment_id, nowIso);
      }
      this.raw.prepare("DELETE FROM users WHERE id = ?").run(user.id);
      return true;
    });
  }

  createInvite(row: InviteRow): void {
    this.raw
      .prepare(
        `INSERT INTO invites (token_hash, created_at, expires_at, used_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(row.token_hash, row.created_at, row.expires_at, row.used_at);
  }

  consumeInvite(tokenHash: string, nowIso: string): boolean {
    const result = this.raw
      .prepare(
        `UPDATE invites SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .run(nowIso, tokenHash, nowIso);
    return Number(result.changes) > 0;
  }

  hasValidInvite(tokenHash: string, nowIso: string): boolean {
    const row = this.raw
      .prepare(
        `SELECT token_hash FROM invites
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .get(tokenHash, nowIso);
    return row !== undefined;
  }

  createOidcSession(row: OidcSessionRow): void {
    this.raw
      .prepare(
        `INSERT INTO oidc_sessions (id_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(row.id_hash, row.user_id, row.created_at, row.expires_at);
  }

  findActiveOidcSession(idHash: string, nowIso: string): OidcSessionRow | undefined {
    return this.raw
      .prepare(
        `SELECT id_hash, user_id, created_at, expires_at FROM oidc_sessions
         WHERE id_hash = ? AND expires_at > ?`,
      )
      .get(idHash, nowIso) as OidcSessionRow | undefined;
  }

  deleteOidcSession(idHash: string): void {
    this.raw.prepare("DELETE FROM oidc_sessions WHERE id_hash = ?").run(idHash);
  }

  createOidcAuthCode(row: OidcAuthCodeRow): void {
    this.raw
      .prepare(
        `INSERT INTO oidc_auth_codes
         (code_hash, user_id, client_id, redirect_uri, code_challenge, scope, nonce, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.code_hash,
        row.user_id,
        row.client_id,
        row.redirect_uri,
        row.code_challenge,
        row.scope,
        row.nonce,
        row.expires_at,
        row.consumed_at,
      );
  }

  consumeOidcAuthCode(codeHash: string, nowIso: string): OidcAuthCodeRow | undefined {
    return this.transaction(() => {
      const row = this.raw
        .prepare(
          `SELECT code_hash, user_id, client_id, redirect_uri, code_challenge, scope, nonce, expires_at, consumed_at
           FROM oidc_auth_codes WHERE code_hash = ?`,
        )
        .get(codeHash) as OidcAuthCodeRow | undefined;
      if (!row || row.consumed_at !== null || row.expires_at <= nowIso) {
        return undefined;
      }
      this.raw
        .prepare("UPDATE oidc_auth_codes SET consumed_at = ? WHERE code_hash = ?")
        .run(nowIso, codeHash);
      return row;
    });
  }

  insertOidcRefreshToken(row: OidcRefreshTokenRow): void {
    this.raw
      .prepare(
        `INSERT INTO oidc_refresh_tokens
         (token_hash, family_id, user_id, client_id, scope, expires_at, revoked_at, replaced_by_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.token_hash,
        row.family_id,
        row.user_id,
        row.client_id,
        row.scope,
        row.expires_at,
        row.revoked_at,
        row.replaced_by_hash,
      );
  }

  findOidcRefreshToken(tokenHash: string): OidcRefreshTokenRow | undefined {
    return this.raw
      .prepare(
        `SELECT token_hash, family_id, user_id, client_id, scope, expires_at, revoked_at, replaced_by_hash
         FROM oidc_refresh_tokens WHERE token_hash = ?`,
      )
      .get(tokenHash) as OidcRefreshTokenRow | undefined;
  }

  revokeRefreshTokenFamily(familyId: string, nowIso: string): void {
    this.raw
      .prepare(
        "UPDATE oidc_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?",
      )
      .run(nowIso, familyId);
  }

  replaceOidcRefreshToken(
    previous: OidcRefreshTokenRow,
    next: OidcRefreshTokenRow,
    nowIso: string,
  ): boolean {
    return this.transaction(() => {
      const result = this.raw
        .prepare(
          `UPDATE oidc_refresh_tokens SET revoked_at = ?, replaced_by_hash = ?
           WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
        )
        .run(nowIso, next.token_hash, previous.token_hash, nowIso);
      if (Number(result.changes) === 0) {
        if (this.findOidcRefreshToken(previous.token_hash)?.revoked_at) {
          this.revokeRefreshTokenFamily(previous.family_id, nowIso);
        }
        return false;
      }
      this.insertOidcRefreshToken(next);
      return true;
    });
  }

  revokeOidcRefreshToken(tokenHash: string, nowIso: string): void {
    this.raw
      .prepare(
        "UPDATE oidc_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?",
      )
      .run(nowIso, tokenHash);
  }

  createOidcDeviceCode(row: OidcDeviceCodeRow): void {
    this.raw
      .prepare(
        `INSERT INTO oidc_device_codes
         (device_code_hash, user_code, client_id, scope, user_id, status, expires_at, interval_sec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.device_code_hash,
        row.user_code,
        row.client_id,
        row.scope,
        row.user_id,
        row.status,
        row.expires_at,
        row.interval_sec,
      );
  }

  findOidcDeviceCodeByHash(deviceCodeHash: string): OidcDeviceCodeRow | undefined {
    return this.raw
      .prepare(
        `SELECT device_code_hash, user_code, client_id, scope, user_id, status, expires_at, interval_sec
         FROM oidc_device_codes WHERE device_code_hash = ?`,
      )
      .get(deviceCodeHash) as OidcDeviceCodeRow | undefined;
  }

  findOidcDeviceCodeByUserCode(userCode: string): OidcDeviceCodeRow | undefined {
    return this.raw
      .prepare(
        `SELECT device_code_hash, user_code, client_id, scope, user_id, status, expires_at, interval_sec
         FROM oidc_device_codes WHERE user_code = ?`,
      )
      .get(userCode) as OidcDeviceCodeRow | undefined;
  }

  authorizeOidcDeviceCode(userCode: string, userId: string, nowIso: string): boolean {
    const result = this.raw
      .prepare(
        `UPDATE oidc_device_codes SET status = 'authorized', user_id = ?
         WHERE user_code = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(userId, userCode, nowIso);
    return Number(result.changes) > 0;
  }

  denyOidcDeviceCode(userCode: string): void {
    this.raw
      .prepare(
        "UPDATE oidc_device_codes SET status = 'denied' WHERE user_code = ? AND status = 'pending'",
      )
      .run(userCode);
  }

  consumeOidcDeviceCode(deviceCodeHash: string): void {
    this.raw
      .prepare("UPDATE oidc_device_codes SET status = 'consumed' WHERE device_code_hash = ?")
      .run(deviceCodeHash);
  }

  consumeDpopJti(jti: string, expiresAtSec: number, nowSec: number): boolean {
    return this.transaction(() => {
      this.raw.prepare("DELETE FROM dpop_jtis WHERE expires_at <= ?").run(nowSec);
      const existing = this.raw.prepare("SELECT jti FROM dpop_jtis WHERE jti = ?").get(jti);
      if (existing !== undefined) {
        return false;
      }
      this.raw
        .prepare("INSERT INTO dpop_jtis (jti, expires_at) VALUES (?, ?)")
        .run(jti, expiresAtSec);
      return true;
    });
  }

  createLinkChallenge(row: LinkChallengeRow): void {
    this.raw
      .prepare(
        `INSERT INTO link_challenges
         (challenge, user_id, notifications_enabled, live_activities_enabled, managed_tunnels_enabled, provider_kind, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.challenge,
        row.user_id,
        row.notifications_enabled,
        row.live_activities_enabled,
        row.managed_tunnels_enabled,
        row.provider_kind,
        row.expires_at,
        row.consumed_at,
      );
  }

  consumeLinkChallenge(
    challenge: string,
    userId: string,
    nowIso: string,
  ): LinkChallengeRow | undefined {
    return this.transaction(() => {
      const row = this.raw
        .prepare(
          `SELECT challenge, user_id, notifications_enabled, live_activities_enabled, managed_tunnels_enabled, provider_kind, expires_at, consumed_at
           FROM link_challenges WHERE challenge = ?`,
        )
        .get(challenge) as LinkChallengeRow | undefined;
      if (!row || row.user_id !== userId || row.consumed_at !== null || row.expires_at <= nowIso) {
        return undefined;
      }
      this.raw
        .prepare("UPDATE link_challenges SET consumed_at = ? WHERE challenge = ?")
        .run(nowIso, challenge);
      return row;
    });
  }

  upsertEnvironmentLink(row: EnvironmentLinkRow): void {
    this.raw
      .prepare(
        `INSERT INTO environment_links
         (user_id, environment_id, environment_public_key, credential_hash, label, http_base_url, ws_base_url, provider_kind, notifications_enabled, live_activities_enabled, hold_webhooks_while_offline, linked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, environment_id) DO UPDATE SET
           environment_public_key = excluded.environment_public_key,
           credential_hash = excluded.credential_hash,
           label = excluded.label,
           http_base_url = excluded.http_base_url,
           ws_base_url = excluded.ws_base_url,
           provider_kind = excluded.provider_kind,
           notifications_enabled = excluded.notifications_enabled,
           live_activities_enabled = excluded.live_activities_enabled,
           hold_webhooks_while_offline = excluded.hold_webhooks_while_offline,
           linked_at = excluded.linked_at`,
      )
      .run(
        row.user_id,
        row.environment_id,
        row.environment_public_key,
        row.credential_hash,
        row.label,
        row.http_base_url,
        row.ws_base_url,
        row.provider_kind,
        row.notifications_enabled,
        row.live_activities_enabled,
        row.hold_webhooks_while_offline,
        row.linked_at,
      );
  }

  getEnvironmentLinkForUser(userId: string, environmentId: string): EnvironmentLinkRow | undefined {
    return this.raw
      .prepare(
        `SELECT user_id, environment_id, environment_public_key, credential_hash, label, http_base_url, ws_base_url, provider_kind, notifications_enabled, live_activities_enabled, hold_webhooks_while_offline, linked_at
         FROM environment_links WHERE user_id = ? AND environment_id = ?`,
      )
      .get(userId, environmentId) as EnvironmentLinkRow | undefined;
  }

  getEnvironmentLinkByCredentialHash(credentialHash: string): EnvironmentLinkRow | undefined {
    return this.raw
      .prepare(
        `SELECT user_id, environment_id, environment_public_key, credential_hash, label, http_base_url, ws_base_url, provider_kind, notifications_enabled, live_activities_enabled, hold_webhooks_while_offline, linked_at
         FROM environment_links WHERE credential_hash = ?`,
      )
      .get(credentialHash) as EnvironmentLinkRow | undefined;
  }

  listEnvironmentLinksForUser(userId: string): ReadonlyArray<EnvironmentLinkRow> {
    return this.raw
      .prepare(
        `SELECT user_id, environment_id, environment_public_key, credential_hash, label, http_base_url, ws_base_url, provider_kind, notifications_enabled, live_activities_enabled, hold_webhooks_while_offline, linked_at
         FROM environment_links WHERE user_id = ? ORDER BY linked_at ASC`,
      )
      .all(userId) as unknown as ReadonlyArray<EnvironmentLinkRow>;
  }

  listEnvironmentLinksByEnvironment(environmentId: string): ReadonlyArray<EnvironmentLinkRow> {
    return this.raw
      .prepare(
        `SELECT user_id, environment_id, environment_public_key, credential_hash, label, http_base_url, ws_base_url, provider_kind, notifications_enabled, live_activities_enabled, hold_webhooks_while_offline, linked_at
         FROM environment_links WHERE environment_id = ?`,
      )
      .all(environmentId) as unknown as ReadonlyArray<EnvironmentLinkRow>;
  }

  deleteEnvironmentLink(userId: string, environmentId: string): boolean {
    const result = this.raw
      .prepare("DELETE FROM environment_links WHERE user_id = ? AND environment_id = ?")
      .run(userId, environmentId);
    return Number(result.changes) > 0;
  }

  updateEnvironmentLinkPreferences(
    environmentId: string,
    holdWebhooksWhileOffline: boolean,
  ): number {
    const result = this.raw
      .prepare(
        "UPDATE environment_links SET hold_webhooks_while_offline = ? WHERE environment_id = ?",
      )
      .run(holdWebhooksWhileOffline ? 1 : 0, environmentId);
    return Number(result.changes);
  }

  updateEnvironmentLiveActivityPreference(
    userId: string,
    environmentId: string,
    liveActivitiesEnabled: boolean,
  ): boolean {
    const result = this.raw
      .prepare(
        "UPDATE environment_links SET live_activities_enabled = ? WHERE user_id = ? AND environment_id = ?",
      )
      .run(liveActivitiesEnabled ? 1 : 0, userId, environmentId);
    return Number(result.changes) > 0;
  }

  upsertAllocation(row: ManagedEndpointAllocationRow): void {
    this.raw
      .prepare(
        `INSERT INTO managed_endpoint_allocations
         (environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id) DO UPDATE SET
           endpoint_key = excluded.endpoint_key,
           tunnel_id = excluded.tunnel_id,
           tunnel_name = excluded.tunnel_name,
           hostname = excluded.hostname,
           connector_token_hash = excluded.connector_token_hash,
           origin_json = excluded.origin_json,
           ready_at = excluded.ready_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.environment_id,
        row.endpoint_key,
        row.tunnel_id,
        row.tunnel_name,
        row.hostname,
        row.connector_token_hash,
        row.origin_json,
        row.ready_at,
        row.created_at,
        row.updated_at,
      );
  }

  getAllocationByEnvironment(environmentId: string): ManagedEndpointAllocationRow | undefined {
    return this.raw
      .prepare(
        `SELECT environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at
         FROM managed_endpoint_allocations WHERE environment_id = ?`,
      )
      .get(environmentId) as ManagedEndpointAllocationRow | undefined;
  }

  getAllocationByHostname(hostname: string): ManagedEndpointAllocationRow | undefined {
    return this.raw
      .prepare(
        `SELECT environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at
         FROM managed_endpoint_allocations WHERE hostname = ?`,
      )
      .get(hostname.toLowerCase()) as ManagedEndpointAllocationRow | undefined;
  }

  getAllocationByEndpointKey(endpointKey: string): ManagedEndpointAllocationRow | undefined {
    return this.raw
      .prepare(
        `SELECT environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at
         FROM managed_endpoint_allocations WHERE endpoint_key = ?`,
      )
      .get(endpointKey.toLowerCase()) as ManagedEndpointAllocationRow | undefined;
  }

  getAllocationByTunnelId(tunnelId: string): ManagedEndpointAllocationRow | undefined {
    return this.raw
      .prepare(
        `SELECT environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at
         FROM managed_endpoint_allocations WHERE tunnel_id = ?`,
      )
      .get(tunnelId) as ManagedEndpointAllocationRow | undefined;
  }

  getAllocationByConnectorTokenHash(
    connectorTokenHash: string,
  ): ManagedEndpointAllocationRow | undefined {
    return this.raw
      .prepare(
        `SELECT environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at
         FROM managed_endpoint_allocations WHERE connector_token_hash = ?`,
      )
      .get(connectorTokenHash) as ManagedEndpointAllocationRow | undefined;
  }

  listAllAllocations(): ReadonlyArray<ManagedEndpointAllocationRow> {
    return this.raw
      .prepare(
        `SELECT environment_id, endpoint_key, tunnel_id, tunnel_name, hostname, connector_token_hash, origin_json, ready_at, created_at, updated_at
         FROM managed_endpoint_allocations`,
      )
      .all() as unknown as ReadonlyArray<ManagedEndpointAllocationRow>;
  }

  updateAllocationReadyAt(tunnelId: string, readyAt: string | null, updatedAt: string): void {
    this.raw
      .prepare(
        "UPDATE managed_endpoint_allocations SET ready_at = ?, updated_at = ? WHERE tunnel_id = ?",
      )
      .run(readyAt, updatedAt, tunnelId);
  }

  updateAllocationOrigin(environmentId: string, originJson: string, updatedAt: string): void {
    this.raw
      .prepare(
        "UPDATE managed_endpoint_allocations SET origin_json = ?, updated_at = ? WHERE environment_id = ?",
      )
      .run(originJson, updatedAt, environmentId);
  }

  rotateAllocationConnectorTokenHash(
    environmentId: string,
    connectorTokenHash: string,
    updatedAt: string,
  ): void {
    this.raw
      .prepare(
        "UPDATE managed_endpoint_allocations SET connector_token_hash = ?, updated_at = ? WHERE environment_id = ?",
      )
      .run(connectorTokenHash, updatedAt, environmentId);
  }

  clearAllocationConnector(environmentId: string, updatedAt: string): void {
    this.raw
      .prepare(
        "UPDATE managed_endpoint_allocations SET connector_token_hash = NULL, ready_at = NULL, updated_at = ? WHERE environment_id = ?",
      )
      .run(updatedAt, environmentId);
  }

  clearUnownedAllocationConnector(environmentId: string, updatedAt: string): string | undefined {
    const row = this.raw
      .prepare(
        `UPDATE managed_endpoint_allocations
         SET connector_token_hash = NULL, ready_at = NULL, updated_at = ?
         WHERE environment_id = ? AND connector_token_hash IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM environment_links WHERE environment_id = ? AND provider_kind = 't3_relay'
         ) RETURNING tunnel_id`,
      )
      .get(updatedAt, environmentId, environmentId) as { tunnel_id: string } | undefined;
    return row?.tunnel_id;
  }

  upsertMobileDevice(row: MobileDeviceRow): void {
    this.raw
      .prepare(
        `INSERT INTO mobile_devices
         (user_id, device_id, platform, ios_major_version, android_api_level, push_token, push_to_start_token, activity_push_token, bundle_id, aps_environment, app_version, device_name, preferences_json, last_aggregate_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, device_id) DO UPDATE SET
           platform = excluded.platform,
           ios_major_version = COALESCE(excluded.ios_major_version, mobile_devices.ios_major_version),
           android_api_level = COALESCE(excluded.android_api_level, mobile_devices.android_api_level),
           push_token = COALESCE(excluded.push_token, mobile_devices.push_token),
           push_to_start_token = COALESCE(excluded.push_to_start_token, mobile_devices.push_to_start_token),
           activity_push_token = COALESCE(excluded.activity_push_token, mobile_devices.activity_push_token),
           bundle_id = COALESCE(excluded.bundle_id, mobile_devices.bundle_id),
           aps_environment = COALESCE(excluded.aps_environment, mobile_devices.aps_environment),
           app_version = COALESCE(excluded.app_version, mobile_devices.app_version),
           device_name = COALESCE(excluded.device_name, mobile_devices.device_name),
           preferences_json = COALESCE(excluded.preferences_json, mobile_devices.preferences_json),
           last_aggregate_json = COALESCE(excluded.last_aggregate_json, mobile_devices.last_aggregate_json),
           updated_at = excluded.updated_at`,
      )
      .run(
        row.user_id,
        row.device_id,
        row.platform,
        row.ios_major_version,
        row.android_api_level,
        row.push_token,
        row.push_to_start_token,
        row.activity_push_token,
        row.bundle_id,
        row.aps_environment,
        row.app_version,
        row.device_name,
        row.preferences_json,
        row.last_aggregate_json,
        row.updated_at,
      );
  }

  setMobileDeviceActivityToken(
    userId: string,
    deviceId: string,
    activityPushToken: string | null,
    updatedAt: string,
  ): boolean {
    const result = this.raw
      .prepare(
        `UPDATE mobile_devices SET activity_push_token = ?, updated_at = ?
         WHERE user_id = ? AND device_id = ?`,
      )
      .run(activityPushToken, updatedAt, userId, deviceId);
    return Number(result.changes) > 0;
  }

  clearMobileDevicePushToken(userId: string, deviceId: string): void {
    this.raw
      .prepare("UPDATE mobile_devices SET push_token = NULL WHERE user_id = ? AND device_id = ?")
      .run(userId, deviceId);
  }

  clearMobileDeviceActivityToken(userId: string, deviceId: string): void {
    this.raw
      .prepare(
        "UPDATE mobile_devices SET activity_push_token = NULL WHERE user_id = ? AND device_id = ?",
      )
      .run(userId, deviceId);
  }

  updateMobileDeviceLastAggregate(
    userId: string,
    deviceId: string,
    aggregateJson: string,
    updatedAt: string,
  ): void {
    this.raw
      .prepare(
        `UPDATE mobile_devices SET last_aggregate_json = ?, updated_at = ?
         WHERE user_id = ? AND device_id = ?`,
      )
      .run(aggregateJson, updatedAt, userId, deviceId);
  }

  listMobileDevicesForUser(userId: string): ReadonlyArray<MobileDeviceRow> {
    return this.raw
      .prepare(
        `SELECT user_id, device_id, platform, ios_major_version, android_api_level, push_token, push_to_start_token, activity_push_token, bundle_id, aps_environment, app_version, device_name, preferences_json, last_aggregate_json, updated_at
         FROM mobile_devices WHERE user_id = ? ORDER BY updated_at DESC`,
      )
      .all(userId) as unknown as ReadonlyArray<MobileDeviceRow>;
  }

  getMobileDevice(userId: string, deviceId: string): MobileDeviceRow | undefined {
    return this.raw
      .prepare(
        `SELECT user_id, device_id, platform, ios_major_version, android_api_level, push_token, push_to_start_token, activity_push_token, bundle_id, aps_environment, app_version, device_name, preferences_json, last_aggregate_json, updated_at
         FROM mobile_devices WHERE user_id = ? AND device_id = ?`,
      )
      .get(userId, deviceId) as MobileDeviceRow | undefined;
  }

  deleteMobileDevice(userId: string, deviceId: string): boolean {
    const result = this.raw
      .prepare("DELETE FROM mobile_devices WHERE user_id = ? AND device_id = ?")
      .run(userId, deviceId);
    return Number(result.changes) > 0;
  }

  upsertAgentActivity(row: AgentActivityRow): void {
    this.raw
      .prepare(
        `INSERT INTO agent_activity_rows (environment_id, thread_id, state_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(environment_id, thread_id) DO UPDATE SET
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`,
      )
      .run(row.environment_id, row.thread_id, row.state_json, row.updated_at);
  }

  deleteAgentActivity(environmentId: string, threadId: string): void {
    this.raw
      .prepare("DELETE FROM agent_activity_rows WHERE environment_id = ? AND thread_id = ?")
      .run(environmentId, threadId);
  }

  listAgentActivityForUser(userId: string): ReadonlyArray<AgentActivityRow> {
    return this.raw
      .prepare(
        `SELECT r.environment_id, r.thread_id, r.state_json, r.updated_at
         FROM agent_activity_rows r
         INNER JOIN environment_links l ON l.environment_id = r.environment_id
         WHERE l.user_id = ? AND (l.notifications_enabled = 1 OR l.live_activities_enabled = 1)`,
      )
      .all(userId) as unknown as ReadonlyArray<AgentActivityRow>;
  }

  countHeldHooksForEnvironment(environmentId: string): number {
    const row = this.raw
      .prepare("SELECT COUNT(*) AS cnt FROM held_hooks WHERE environment_id = ?")
      .get(environmentId) as { cnt: number };
    return row.cnt;
  }

  insertHeldHook(row: HeldHookRow): void {
    this.raw
      .prepare(
        `INSERT INTO held_hooks
         (id, environment_id, endpoint_key, raw_hook_id, raw_token, method, query, headers_json, body, received_at, attempts, next_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.environment_id,
        row.endpoint_key,
        row.raw_hook_id,
        row.raw_token,
        row.method,
        row.query,
        row.headers_json,
        row.body,
        row.received_at,
        row.attempts,
        row.next_attempt_at,
      );
  }

  listDueHeldHooks(environmentId: string, nowMs: number): ReadonlyArray<HeldHookRow> {
    return this.raw
      .prepare(
        `SELECT id, environment_id, endpoint_key, raw_hook_id, raw_token, method, query, headers_json, body, received_at, attempts, next_attempt_at
         FROM held_hooks WHERE environment_id = ? AND next_attempt_at <= ?
         ORDER BY received_at ASC`,
      )
      .all(environmentId, nowMs) as unknown as ReadonlyArray<HeldHookRow>;
  }

  deleteHeldHook(id: string): void {
    this.raw.prepare("DELETE FROM held_hooks WHERE id = ?").run(id);
  }

  rescheduleHeldHook(id: string, attempts: number, nextAttemptAt: number): void {
    this.raw
      .prepare("UPDATE held_hooks SET attempts = ?, next_attempt_at = ? WHERE id = ?")
      .run(attempts, nextAttemptAt, id);
  }

  pruneExpiredHeldHooks(cutoffIso: string): void {
    this.raw.prepare("DELETE FROM held_hooks WHERE received_at < ?").run(cutoffIso);
  }
}
