// oxlint-disable effecttsgo/node-builtin-import -- Uses Node crypto timingSafeEqual and URL parsing for OAuth/OIDC flows.
// oxlint-disable effecttsgo/global-date -- OAuth authorization codes, sessions, and tokens track wall-clock expirations.
import * as jose from "jose";
import * as NodeCrypto from "node:crypto";

import type { ConnectConfig } from "../config.ts";
import type { ConnectDatabase, OidcRefreshTokenRow, UserRow } from "../db.ts";
import {
  hashPassword,
  randomOpaqueToken,
  RelayCrypto,
  sha256Base64Url,
  sha256Hex,
  verifyPassword,
} from "../relay/RelayCrypto.ts";

const SESSION_COOKIE_NAME = "t3_connect_session";
const CSRF_COOKIE_NAME = "t3_connect_csrf";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1_000;
const ACCESS_TOKEN_TTL_SEC = 15 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const DEVICE_CODE_TTL_MS = 10 * 60 * 1_000;
const SIGN_IN_WINDOW_MS = 60_000;
const MAX_SIGN_IN_ATTEMPTS = 5;
const MAX_PASSWORD_CHECKS = 2;

const BUILTIN_CLIENT_IDS = new Set([
  "t3-connect-web",
  "t3-connect-desktop",
  "t3-connect-mobile",
  "t3-connect-cli",
]);

const NATIVE_REDIRECT_URIS = new Set([
  "t3code://app/oidc/callback",
  "t3code-dev://app/oidc/callback",
  "t3code-fork://app/oidc/callback",
  "t3code://oidc/callback",
  "t3code-preview://oidc/callback",
  "t3code-dev://oidc/callback",
]);

const LOOPBACK_CALLBACK_PATHS = new Set(["/oidc/callback", "/callback"]);
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookies(cookieHeader: string | null): Map<string, string> {
  const result = new Map<string, string>();
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name.length > 0) {
      result.set(name, val);
    }
  }
  return result;
}

function formatCookie(
  name: string,
  value: string,
  options: { readonly maxAgeSec: number; readonly secure: boolean },
): string {
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${options.maxAgeSec}${options.secure ? "; Secure" : ""}`;
}

function generateUserCode(): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    if (i === 4) out += "-";
    out += USER_CODE_ALPHABET[NodeCrypto.randomInt(0, USER_CODE_ALPHABET.length)]!;
  }
  return out;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.byteLength === bufB.byteLength && NodeCrypto.timingSafeEqual(bufA, bufB);
}

interface AuthorizeParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly nonce: string;
  readonly prompt: string;
}

function readAuthorizeParams(params: URLSearchParams): AuthorizeParams | null {
  const responseType = params.get("response_type");
  const clientId = params.get("client_id");
  const redirectUri = params.get("redirect_uri");
  const codeChallenge = params.get("code_challenge");
  const codeChallengeMethod = params.get("code_challenge_method");
  if (
    responseType !== "code" ||
    !clientId ||
    !redirectUri ||
    !codeChallenge ||
    (codeChallengeMethod !== null && codeChallengeMethod !== "S256")
  ) {
    return null;
  }
  return {
    clientId,
    redirectUri,
    scope: params.get("scope")?.trim() || "openid profile email offline_access",
    codeChallenge,
    state: params.get("state") ?? "",
    nonce: params.get("nonce") ?? "",
    prompt: params.get("prompt") ?? "",
  };
}

function buildHiddenAuthorizeFields(params: AuthorizeParams | null): string {
  if (!params) return "";
  return [
    `<input type="hidden" name="response_type" value="code">`,
    `<input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}">`,
    `<input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">`,
    `<input type="hidden" name="scope" value="${escapeHtml(params.scope)}">`,
    `<input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">`,
    `<input type="hidden" name="code_challenge_method" value="S256">`,
    `<input type="hidden" name="state" value="${escapeHtml(params.state)}">`,
    `<input type="hidden" name="nonce" value="${escapeHtml(params.nonce)}">`,
  ].join("\n");
}

function authorizeQueryString(params: AuthorizeParams | null): string {
  if (!params) return "";
  const sp = new URLSearchParams({
    response_type: "code",
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    scope: params.scope,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  });
  if (params.state) sp.set("state", params.state);
  if (params.nonce) sp.set("nonce", params.nonce);
  if (params.prompt) sp.set("prompt", params.prompt);
  return sp.toString();
}

function renderHtmlPage(options: {
  readonly title: string;
  readonly subtitle: string;
  readonly bodyHtml: string;
}): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(options.title)} · T3 Connect</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0d12;
      --card: #131722;
      --border: #23293a;
      --text: #eef1f7;
      --muted: #9aa4b8;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --danger: #ef4444;
      --success: #22c55e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: radial-gradient(circle at top, #171d2c 0%, var(--bg) 60%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
    .subtitle { margin: 0 0 22px; color: var(--muted); font-size: 13px; line-height: 1.45; }
    label { display: block; margin-bottom: 14px; font-size: 13px; color: var(--muted); }
    input[type="email"], input[type="password"], input[type="text"] {
      width: 100%;
      margin-top: 6px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #0d1018;
      color: var(--text);
      font-size: 14px;
      outline: none;
    }
    input:focus { border-color: var(--accent); }
    button {
      width: 100%;
      margin-top: 8px;
      padding: 11px 14px;
      border-radius: 8px;
      border: none;
      background: var(--accent);
      color: white;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: var(--accent-hover); }
    button.secondary {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .error {
      margin: 0 0 16px;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.4);
      color: #fca5a5;
      font-size: 13px;
    }
    .ok {
      margin: 0 0 16px;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(34, 197, 94, 0.4);
      color: #86efac;
      font-size: 13px;
    }
    .note { margin-top: 16px; font-size: 12px; color: var(--muted); line-height: 1.45; }
    code { background: #0d1018; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
    a { color: #93c5fd; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(options.title)}</h1>
    <p class="subtitle">${escapeHtml(options.subtitle)}</p>
    ${options.bodyHtml}
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
    },
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function oauthErrorResponse(error: string, description: string, status = 400): Response {
  return jsonResponse({ error, error_description: description }, status);
}

export class OidcProvider {
  private readonly config: ConnectConfig;
  private readonly db: ConnectDatabase;
  private readonly crypto: RelayCrypto;
  private readonly allowedClientIds: Set<string>;
  private readonly allowedWebRedirectUris: Set<string>;
  private readonly loginAttempts = new Map<string, { count: number; resetsAt: number }>();
  private pendingPasswordChecks = 0;

  constructor(options: {
    readonly config: ConnectConfig;
    readonly db: ConnectDatabase;
    readonly crypto: RelayCrypto;
  }) {
    this.config = options.config;
    this.db = options.db;
    this.crypto = options.crypto;
    this.allowedClientIds = new Set([...BUILTIN_CLIENT_IDS, ...options.config.extraOidcClientIds]);
    this.allowedWebRedirectUris = new Set<string>([
      `${new URL(options.config.publicUrl).origin}/oidc/callback`,
    ]);
    for (const origin of options.config.allowedWebOrigins) {
      this.allowedWebRedirectUris.add(`${origin}/oidc/callback`);
    }
    if (options.config.hostedAppUrl) {
      this.allowedWebRedirectUris.add(
        `${new URL(options.config.hostedAppUrl).origin}/oidc/callback`,
      );
    }
    if (options.config.hostedAppHost) {
      const protocol = new URL(options.config.publicUrl).protocol;
      this.allowedWebRedirectUris.add(`${protocol}//${options.config.hostedAppHost}/oidc/callback`);
      this.allowedWebRedirectUris.add(`https://${options.config.hostedAppHost}/oidc/callback`);
    }
  }

  private get isHttpsPublic(): boolean {
    return this.config.publicUrl.startsWith("https://");
  }

  isAllowedClientId(clientId: string): boolean {
    return this.allowedClientIds.has(clientId);
  }

  isAllowedRedirectUri(redirectUri: string): boolean {
    if (NATIVE_REDIRECT_URIS.has(redirectUri)) return true;
    if (this.allowedWebRedirectUris.has(redirectUri)) return true;
    try {
      const parsed = new URL(redirectUri);
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "127.0.0.1" ||
          parsed.hostname === "localhost" ||
          parsed.hostname === "[::1]") &&
        LOOPBACK_CALLBACK_PATHS.has(parsed.pathname)
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async handleRequest(request: Request, url: URL): Promise<Response | null> {
    if (this.config.externalOidcIssuer) {
      return null;
    }

    const { pathname } = url;
    if (request.method === "GET" && pathname === "/.well-known/openid-configuration") {
      return this.handleDiscovery();
    }
    if (request.method === "GET" && pathname === "/.well-known/jwks.json") {
      return jsonResponse({ keys: [this.crypto.oidcSigningKey.publicJwk] });
    }
    if (request.method === "POST" && pathname === "/oauth/register") {
      return this.handleDynamicClientRegister(request);
    }
    if (request.method === "GET" && pathname === "/oauth/authorize") {
      return this.handleAuthorizeGet(request, url);
    }
    if (request.method === "GET" && pathname === "/oauth/login") {
      return this.handleLoginGet(request, url);
    }
    if (request.method === "POST" && pathname === "/oauth/login") {
      return this.handleLoginPost(request);
    }
    if (request.method === "GET" && pathname === "/oauth/signup") {
      return this.handleSignupGet(request, url);
    }
    if (request.method === "POST" && pathname === "/oauth/signup") {
      return this.handleSignupPost(request);
    }
    if (request.method === "POST" && pathname === "/oauth/token") {
      return this.handleToken(request);
    }
    if (request.method === "POST" && pathname === "/oauth/device/code") {
      return this.handleDeviceCodeStart(request);
    }
    if (request.method === "GET" && pathname === "/oauth/device") {
      return this.handleDeviceActivateGet(request, url);
    }
    if (request.method === "POST" && pathname === "/oauth/device") {
      return this.handleDeviceActivatePost(request);
    }
    if (request.method === "GET" && pathname === "/oauth/userinfo") {
      return this.handleUserInfo(request);
    }
    if (request.method === "POST" && pathname === "/oauth/revoke") {
      return this.handleRevoke(request);
    }
    if (request.method === "GET" && pathname === "/oauth/logout") {
      return this.handleLogout(request, url);
    }
    return null;
  }

  private handleDiscovery(): Response {
    const base = this.config.publicUrl;
    return jsonResponse({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      device_authorization_endpoint: `${base}/oauth/device/code`,
      userinfo_endpoint: `${base}/oauth/userinfo`,
      revocation_endpoint: `${base}/oauth/revoke`,
      end_session_endpoint: `${base}/oauth/logout`,
      registration_endpoint: `${base}/oauth/register`,
      jwks_uri: `${base}/.well-known/jwks.json`,
      response_types_supported: ["code"],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:device_code",
      ],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["EdDSA"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openid", "profile", "email", "offline_access"],
    });
  }

  private async handleDynamicClientRegister(request: Request): Promise<Response> {
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try {
      body = (await request.json()) as { redirect_uris?: unknown; client_name?: unknown };
    } catch {
      return oauthErrorResponse("invalid_client_metadata", "Expected JSON request body");
    }
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string")
      : [];
    if (redirectUris.length === 0 || !redirectUris.every((u) => this.isAllowedRedirectUri(u))) {
      return oauthErrorResponse(
        "invalid_redirect_uri",
        "Redirect URIs must point to localhost or a registered client callback.",
      );
    }
    return jsonResponse(
      {
        client_id: "t3-connect-cli",
        ...(typeof body.client_name === "string" ? { client_name: body.client_name } : {}),
        token_endpoint_auth_method: "none",
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:device_code",
        ],
        response_types: ["code"],
        redirect_uris: redirectUris,
      },
      201,
    );
  }

  private readAuthenticatedSessionUser(request: Request): UserRow | null {
    const cookies = parseCookies(request.headers.get("cookie"));
    const rawSession = cookies.get(SESSION_COOKIE_NAME);
    if (!rawSession) return null;
    const session = this.db.findActiveOidcSession(sha256Hex(rawSession), new Date().toISOString());
    if (!session) return null;
    return this.db.findUserById(session.user_id) ?? null;
  }

  private verifyCsrf(request: Request, formCsrf: string | null): boolean {
    if (!formCsrf) return false;
    const cookies = parseCookies(request.headers.get("cookie"));
    const cookieCsrf = cookies.get(CSRF_COOKIE_NAME);
    if (!cookieCsrf) return false;
    return constantTimeStringEqual(cookieCsrf, formCsrf);
  }

  private issueCsrfResponse(response: Response): {
    readonly csrfToken: string;
    readonly response: Response;
  } {
    const token = randomOpaqueToken(24);
    const headers = new Headers(response.headers);
    headers.append(
      "set-cookie",
      formatCookie(CSRF_COOKIE_NAME, token, { maxAgeSec: 900, secure: this.isHttpsPublic }),
    );
    return {
      csrfToken: token,
      response: new Response(response.body, { status: response.status, headers }),
    };
  }

  private renderLoginForm(options: {
    readonly error?: string;
    readonly email?: string;
    readonly authorize: AuthorizeParams | null;
    readonly deviceUserCode?: string;
  }): Response {
    const csrfToken = randomOpaqueToken(24);
    const deviceHidden = options.deviceUserCode
      ? `<input type="hidden" name="device_user_code" value="${escapeHtml(options.deviceUserCode)}">`
      : "";
    const signupHint = this.config.allowRegistration
      ? `<p class="note">No account yet? <a href="/oauth/signup${options.authorize ? `?${authorizeQueryString(options.authorize)}` : ""}">Create an account</a>.</p>`
      : `<p class="note">Need an account? Ask the server admin for an invite link or run <code>t3-connect invite create</code>.</p>`;
    const res = renderHtmlPage({
      title: "Sign in",
      subtitle: "Sign in to your self-hosted T3 Connect server.",
      bodyHtml: `
        ${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ""}
        <form method="post" action="/oauth/login">
          <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
          ${buildHiddenAuthorizeFields(options.authorize)}
          ${deviceHidden}
          <label>Email
            <input type="email" name="email" required autocomplete="username" value="${escapeHtml(options.email ?? "")}">
          </label>
          <label>Password
            <input type="password" name="password" required autocomplete="current-password">
          </label>
          <button type="submit">Sign in</button>
        </form>
        ${signupHint}
      `,
    });
    const headers = new Headers(res.headers);
    headers.append(
      "set-cookie",
      formatCookie(CSRF_COOKIE_NAME, csrfToken, { maxAgeSec: 900, secure: this.isHttpsPublic }),
    );
    return new Response(res.body, { status: res.status, headers });
  }

  private async handleAuthorizeGet(request: Request, url: URL): Promise<Response> {
    const authParams = readAuthorizeParams(url.searchParams);
    if (!authParams) {
      return renderHtmlPage({
        title: "Invalid authorization request",
        subtitle:
          "Required OAuth PKCE parameters (response_type=code, client_id, redirect_uri, code_challenge) are missing or invalid.",
        bodyHtml: "",
      });
    }
    if (!this.isAllowedClientId(authParams.clientId)) {
      return renderHtmlPage({
        title: "Unknown client",
        subtitle: `Client "${authParams.clientId}" is not allowed on this server.`,
        bodyHtml: "",
      });
    }
    if (!this.isAllowedRedirectUri(authParams.redirectUri)) {
      return renderHtmlPage({
        title: "Invalid redirect URI",
        subtitle: `Redirect URI "${authParams.redirectUri}" is not permitted.`,
        bodyHtml: "",
      });
    }

    const user = this.readAuthenticatedSessionUser(request);
    if (!user || authParams.prompt.split(/\s+/u).includes("login")) {
      return this.renderLoginForm({ authorize: authParams });
    }
    return this.redirectWithAuthorizationCode(user, authParams);
  }

  private redirectWithAuthorizationCode(user: UserRow, params: AuthorizeParams): Response {
    const rawCode = randomOpaqueToken(32);
    const nowMs = Date.now();
    this.db.createOidcAuthCode({
      code_hash: sha256Hex(rawCode),
      user_id: user.id,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      scope: params.scope,
      nonce: params.nonce || null,
      expires_at: new Date(nowMs + AUTH_CODE_TTL_MS).toISOString(),
      consumed_at: null,
    });
    const destination = new URL(params.redirectUri);
    destination.searchParams.set("code", rawCode);
    if (params.state) {
      destination.searchParams.set("state", params.state);
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: destination.toString(),
        "cache-control": "no-store",
      },
    });
  }

  private async handleLoginGet(request: Request, url: URL): Promise<Response> {
    const user = this.readAuthenticatedSessionUser(request);
    const authorize = readAuthorizeParams(url.searchParams);
    if (
      user &&
      authorize &&
      !authorize.prompt.split(/\s+/u).includes("login") &&
      this.isAllowedClientId(authorize.clientId) &&
      this.isAllowedRedirectUri(authorize.redirectUri)
    ) {
      return this.redirectWithAuthorizationCode(user, authorize);
    }
    if (user && !authorize) {
      return renderHtmlPage({
        title: "Signed in",
        subtitle: `You are signed in as ${user.email}. You can return to the T3 app or close this tab.`,
        bodyHtml: `<a href="/oauth/logout"><button type="button" class="secondary">Sign out</button></a>`,
      });
    }
    return this.renderLoginForm({ authorize });
  }

  private async handleLoginPost(request: Request): Promise<Response> {
    const formText = await request.text();
    const form = new URLSearchParams(formText);
    const authorize = readAuthorizeParams(form);
    const email = (form.get("email") ?? "").trim().toLowerCase();
    const password = form.get("password") ?? "";
    const deviceUserCode = (form.get("device_user_code") ?? "").trim().toUpperCase();

    if (!this.verifyCsrf(request, form.get("_csrf"))) {
      return this.renderLoginForm({
        error: "Session check failed. Please try signing in again.",
        email,
        authorize,
        ...(deviceUserCode ? { deviceUserCode } : {}),
      });
    }

    const user = this.db.findUserByEmail(email);
    const attempts = user && this.loginAttempts.get(user.id);
    const now = Date.now();
    const activeAttempts = attempts && attempts.resetsAt > now ? attempts : null;
    if (
      this.pendingPasswordChecks >= MAX_PASSWORD_CHECKS ||
      (activeAttempts && activeAttempts.count >= MAX_SIGN_IN_ATTEMPTS)
    ) {
      const retryAfter =
        activeAttempts && activeAttempts.count >= MAX_SIGN_IN_ATTEMPTS
          ? Math.ceil((activeAttempts.resetsAt - now) / 1_000)
          : 1;
      return new Response("Too many sign-in attempts. Try again shortly.", {
        status: 429,
        headers: { "retry-after": String(retryAfter), "cache-control": "no-store" },
      });
    }
    let accepted = false;
    if (user) {
      this.loginAttempts.set(user.id, {
        count: (activeAttempts?.count ?? 0) + 1,
        resetsAt: activeAttempts?.resetsAt ?? now + SIGN_IN_WINDOW_MS,
      });
      this.pendingPasswordChecks += 1;
      try {
        accepted = await verifyPassword(password, user.password_hash);
      } finally {
        this.pendingPasswordChecks -= 1;
      }
    }
    if (!user || !accepted) {
      return this.renderLoginForm({
        error: "Invalid email or password.",
        email,
        authorize,
        ...(deviceUserCode ? { deviceUserCode } : {}),
      });
    }
    this.loginAttempts.delete(user.id);

    const rawSessionId = randomOpaqueToken(32);
    const nowMs = Date.now();
    this.db.createOidcSession({
      id_hash: sha256Hex(rawSessionId),
      user_id: user.id,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + SESSION_TTL_MS).toISOString(),
    });
    const sessionCookie = formatCookie(SESSION_COOKIE_NAME, rawSessionId, {
      maxAgeSec: Math.floor(SESSION_TTL_MS / 1_000),
      secure: this.isHttpsPublic,
    });

    if (deviceUserCode) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `/oauth/device?user_code=${encodeURIComponent(deviceUserCode)}`,
          "set-cookie": sessionCookie,
          "cache-control": "no-store",
        },
      });
    }

    if (
      authorize &&
      this.isAllowedClientId(authorize.clientId) &&
      this.isAllowedRedirectUri(authorize.redirectUri)
    ) {
      const redirect = this.redirectWithAuthorizationCode(user, authorize);
      const headers = new Headers(redirect.headers);
      headers.append("set-cookie", sessionCookie);
      return new Response(null, { status: 302, headers });
    }

    const done = renderHtmlPage({
      title: "Signed in",
      subtitle: `Signed in as ${user.email}. You may close this window.`,
      bodyHtml: `<a href="/oauth/logout"><button type="button" class="secondary">Sign out</button></a>`,
    });
    const headers = new Headers(done.headers);
    headers.append("set-cookie", sessionCookie);
    return new Response(done.body, { status: 200, headers });
  }

  private renderSignupForm(options: {
    readonly invite: string;
    readonly error?: string;
    readonly email?: string;
    readonly name?: string;
    readonly authorize: AuthorizeParams | null;
  }): Response {
    const inviteValid =
      this.config.allowRegistration ||
      (options.invite.length > 0 &&
        this.db.hasValidInvite(sha256Hex(options.invite), new Date().toISOString()));
    if (!inviteValid) {
      return renderHtmlPage({
        title: "Registration disabled",
        subtitle:
          "Open registration is turned off on this server. Request a valid invite link from the administrator.",
        bodyHtml: `<p class="note"><a href="/oauth/login">Back to sign in</a></p>`,
      });
    }
    const csrfToken = randomOpaqueToken(24);
    const res = renderHtmlPage({
      title: "Create account",
      subtitle: "Set up your account on this T3 Connect server.",
      bodyHtml: `
        ${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ""}
        <form method="post" action="/oauth/signup">
          <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
          <input type="hidden" name="invite" value="${escapeHtml(options.invite)}">
          ${buildHiddenAuthorizeFields(options.authorize)}
          <label>Name
            <input type="text" name="name" required value="${escapeHtml(options.name ?? "")}">
          </label>
          <label>Email
            <input type="email" name="email" required autocomplete="username" value="${escapeHtml(options.email ?? "")}">
          </label>
          <label>Password (min 8 characters)
            <input type="password" name="password" required minlength="8" autocomplete="new-password">
          </label>
          <button type="submit">Create account</button>
        </form>
      `,
    });
    const headers = new Headers(res.headers);
    headers.append(
      "set-cookie",
      formatCookie(CSRF_COOKIE_NAME, csrfToken, { maxAgeSec: 900, secure: this.isHttpsPublic }),
    );
    return new Response(res.body, { status: res.status, headers });
  }

  private handleSignupGet(_request: Request, url: URL): Response {
    return this.renderSignupForm({
      invite: url.searchParams.get("invite") ?? "",
      authorize: readAuthorizeParams(url.searchParams),
    });
  }

  private async handleSignupPost(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const invite = (form.get("invite") ?? "").trim();
    const email = (form.get("email") ?? "").trim().toLowerCase();
    const name = (form.get("name") ?? "").trim() || email.split("@")[0] || "User";
    const password = form.get("password") ?? "";
    const authorize = readAuthorizeParams(form);

    if (!this.verifyCsrf(request, form.get("_csrf"))) {
      return this.renderSignupForm({
        invite,
        error: "Session check failed. Please try again.",
        email,
        name,
        authorize,
      });
    }
    if (!email.includes("@") || password.length < 8) {
      return this.renderSignupForm({
        invite,
        error: "Enter a valid email and a password of at least 8 characters.",
        email,
        name,
        authorize,
      });
    }

    const nowIso = new Date().toISOString();
    const existing = this.db.findUserByEmail(email);
    if (existing) {
      return this.renderSignupForm({
        invite,
        error: "An account with that email already exists.",
        email,
        name,
        authorize,
      });
    }

    if (!this.config.allowRegistration) {
      if (!invite || !this.db.consumeInvite(sha256Hex(invite), nowIso)) {
        return this.renderSignupForm({
          invite: "",
          error: "Invite token is invalid or expired.",
          authorize,
        });
      }
    }

    const user: UserRow = {
      id: NodeCrypto.randomUUID(),
      email,
      name,
      password_hash: hashPassword(password),
      created_at: nowIso,
    };
    this.db.createUser(user);

    const rawSessionId = randomOpaqueToken(32);
    this.db.createOidcSession({
      id_hash: sha256Hex(rawSessionId),
      user_id: user.id,
      created_at: nowIso,
      expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    });
    const sessionCookie = formatCookie(SESSION_COOKIE_NAME, rawSessionId, {
      maxAgeSec: Math.floor(SESSION_TTL_MS / 1_000),
      secure: this.isHttpsPublic,
    });

    if (
      authorize &&
      this.isAllowedClientId(authorize.clientId) &&
      this.isAllowedRedirectUri(authorize.redirectUri)
    ) {
      const redirect = this.redirectWithAuthorizationCode(user, authorize);
      const headers = new Headers(redirect.headers);
      headers.append("set-cookie", sessionCookie);
      return new Response(null, { status: 302, headers });
    }

    const done = renderHtmlPage({
      title: "Account created",
      subtitle: `Signed in as ${user.email}. You can now sign in to T3 Connect from the app or CLI.`,
      bodyHtml: "",
    });
    const headers = new Headers(done.headers);
    headers.append("set-cookie", sessionCookie);
    return new Response(done.body, { status: 200, headers });
  }

  private async mintUserTokens(input: {
    readonly user: UserRow;
    readonly clientId: string;
    readonly scope: string;
    readonly nonce?: string | null;
    readonly previousRefreshToken?: OidcRefreshTokenRow;
  }): Promise<Response> {
    const nowSec = Math.floor(Date.now() / 1_000);
    const accessToken = await new jose.SignJWT({
      scope: input.scope,
      email: input.user.email,
      name: input.user.name,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: this.crypto.oidcSigningKey.kid })
      .setIssuer(this.config.publicUrl)
      .setAudience(this.config.publicUrl)
      .setSubject(input.user.id)
      .setJti(NodeCrypto.randomUUID())
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ACCESS_TOKEN_TTL_SEC)
      .sign(this.crypto.oidcSigningKey.privateKey);

    const scopes = new Set(input.scope.split(/\s+/u).filter(Boolean));
    const idToken = scopes.has("openid")
      ? await new jose.SignJWT({
          email: input.user.email,
          email_verified: false,
          name: input.user.name,
          ...(input.nonce ? { nonce: input.nonce } : {}),
        })
          .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: this.crypto.oidcSigningKey.kid })
          .setIssuer(this.config.publicUrl)
          .setAudience(input.clientId)
          .setSubject(input.user.id)
          .setIssuedAt(nowSec)
          .setExpirationTime(nowSec + ACCESS_TOKEN_TTL_SEC)
          .sign(this.crypto.oidcSigningKey.privateKey)
      : undefined;

    const rawRefreshToken = randomOpaqueToken(32);
    const refreshTokenHash = sha256Hex(rawRefreshToken);
    const refreshRow: OidcRefreshTokenRow = {
      token_hash: refreshTokenHash,
      family_id: input.previousRefreshToken?.family_id ?? NodeCrypto.randomUUID(),
      user_id: input.user.id,
      client_id: input.clientId,
      scope: input.scope,
      expires_at: new Date(Date.now() + REFRESH_TOKEN_TTL_MS).toISOString(),
      revoked_at: null,
      replaced_by_hash: null,
    };
    if (input.previousRefreshToken) {
      const nowIso = new Date().toISOString();
      if (!this.db.replaceOidcRefreshToken(input.previousRefreshToken, refreshRow, nowIso)) {
        return oauthErrorResponse("invalid_grant", "Refresh token is no longer active");
      }
    } else {
      this.db.insertOidcRefreshToken(refreshRow);
    }

    return jsonResponse({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: rawRefreshToken,
      scope: input.scope,
      ...(idToken !== undefined ? { id_token: idToken } : {}),
    });
  }

  private async readFormOrJsonParams(request: Request): Promise<Record<string, string>> {
    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
    const text = await request.text();
    if (contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      } catch {
        return {};
      }
    }
    const sp = new URLSearchParams(text);
    const out: Record<string, string> = {};
    for (const [k, v] of sp.entries()) {
      out[k] = v;
    }
    return out;
  }

  private async handleToken(request: Request): Promise<Response> {
    const params = await this.readFormOrJsonParams(request);
    const grantType = params.grant_type;

    if (grantType === "authorization_code") {
      const code = params.code ?? "";
      const redirectUri = params.redirect_uri ?? "";
      const clientId = params.client_id ?? "";
      const codeVerifier = params.code_verifier ?? "";
      if (!code || !redirectUri || !clientId || !codeVerifier) {
        return oauthErrorResponse("invalid_request", "Missing required token parameters");
      }
      const row = this.db.consumeOidcAuthCode(sha256Hex(code), new Date().toISOString());
      if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri) {
        return oauthErrorResponse("invalid_grant", "Authorization code is invalid or expired");
      }
      const derivedChallenge = sha256Base64Url(codeVerifier);
      if (!constantTimeStringEqual(derivedChallenge, row.code_challenge)) {
        return oauthErrorResponse("invalid_grant", "PKCE code_verifier mismatch");
      }
      const user = this.db.findUserById(row.user_id);
      if (!user) {
        return oauthErrorResponse("invalid_grant", "User account no longer exists");
      }
      return this.mintUserTokens({
        user,
        clientId: row.client_id,
        scope: row.scope,
        nonce: row.nonce,
      });
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.refresh_token ?? "";
      if (!refreshToken) {
        return oauthErrorResponse("invalid_request", "Missing refresh_token");
      }
      const tokenHash = sha256Hex(refreshToken);
      const nowIso = new Date().toISOString();
      const row = this.db.findOidcRefreshToken(tokenHash);
      if (!row) {
        return oauthErrorResponse("invalid_grant", "Unknown refresh token");
      }
      if (row.revoked_at !== null) {
        // Replay of an already-rotated token invalidates the entire family.
        this.db.revokeRefreshTokenFamily(row.family_id, nowIso);
        return oauthErrorResponse("invalid_grant", "Refresh token has been revoked");
      }
      if (row.expires_at <= nowIso) {
        return oauthErrorResponse("invalid_grant", "Refresh token has expired");
      }
      if (params.client_id && params.client_id !== row.client_id) {
        return oauthErrorResponse("invalid_grant", "Client mismatch");
      }
      const user = this.db.findUserById(row.user_id);
      if (!user) {
        return oauthErrorResponse("invalid_grant", "User account no longer exists");
      }
      return this.mintUserTokens({
        user,
        clientId: row.client_id,
        scope: row.scope,
        previousRefreshToken: row,
      });
    }

    if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
      const deviceCode = params.device_code ?? "";
      const clientId = params.client_id ?? "";
      if (!deviceCode || !clientId) {
        return oauthErrorResponse("invalid_request", "Missing device_code or client_id");
      }
      const row = this.db.findOidcDeviceCodeByHash(sha256Hex(deviceCode));
      if (!row || row.client_id !== clientId) {
        return oauthErrorResponse("invalid_grant", "Unknown device_code");
      }
      const nowIso = new Date().toISOString();
      if (row.expires_at <= nowIso) {
        return oauthErrorResponse("expired_token", "Device code expired");
      }
      if (row.status === "denied") {
        return oauthErrorResponse("access_denied", "Device authorization was denied");
      }
      if (row.status === "pending") {
        return oauthErrorResponse("authorization_pending", "Waiting for user authorization");
      }
      if (row.status !== "authorized" || !row.user_id) {
        return oauthErrorResponse("invalid_grant", "Device code has already been consumed");
      }
      const user = this.db.findUserById(row.user_id);
      if (!user) {
        return oauthErrorResponse("invalid_grant", "User account no longer exists");
      }
      this.db.consumeOidcDeviceCode(row.device_code_hash);
      return this.mintUserTokens({ user, clientId: row.client_id, scope: row.scope });
    }

    return oauthErrorResponse(
      "unsupported_grant_type",
      `Unsupported grant_type: ${String(grantType)}`,
    );
  }

  private async handleDeviceCodeStart(request: Request): Promise<Response> {
    const params = await this.readFormOrJsonParams(request);
    const clientId = params.client_id ?? "";
    const scope = params.scope?.trim() || "openid profile email offline_access";
    if (!this.isAllowedClientId(clientId)) {
      return oauthErrorResponse("invalid_client", "Unknown OIDC client_id");
    }
    const rawDeviceCode = randomOpaqueToken(32);
    const userCode = generateUserCode();
    const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_MS).toISOString();
    this.db.createOidcDeviceCode({
      device_code_hash: sha256Hex(rawDeviceCode),
      user_code: userCode,
      client_id: clientId,
      scope,
      user_id: null,
      status: "pending",
      expires_at: expiresAt,
      interval_sec: 5,
    });
    return jsonResponse({
      device_code: rawDeviceCode,
      user_code: userCode,
      verification_uri: `${this.config.publicUrl}/oauth/device`,
      verification_uri_complete: `${this.config.publicUrl}/oauth/device?user_code=${encodeURIComponent(userCode)}`,
      expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1_000),
      interval: 5,
    });
  }

  private handleDeviceActivateGet(request: Request, url: URL): Response {
    const userCode = (url.searchParams.get("user_code") ?? "").trim().toUpperCase();
    const user = this.readAuthenticatedSessionUser(request);
    if (!user) {
      return this.renderLoginForm({
        authorize: null,
        ...(userCode ? { deviceUserCode: userCode } : {}),
      });
    }
    const csrfToken = randomOpaqueToken(24);
    const page = renderHtmlPage({
      title: "Authorize device",
      subtitle: `Signed in as ${user.email}. Enter or confirm the device code shown in your terminal.`,
      bodyHtml: `
        <form method="post" action="/oauth/device">
          <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
          <label>Device code
            <input type="text" name="user_code" required value="${escapeHtml(userCode)}" placeholder="ABCD-EFGH" style="text-transform:uppercase">
          </label>
          <button type="submit" name="decision" value="approve">Authorize device</button>
          <button type="submit" name="decision" value="deny" class="secondary">Deny</button>
        </form>
      `,
    });
    const headers = new Headers(page.headers);
    headers.append(
      "set-cookie",
      formatCookie(CSRF_COOKIE_NAME, csrfToken, { maxAgeSec: 900, secure: this.isHttpsPublic }),
    );
    return new Response(page.body, { status: 200, headers });
  }

  private async handleDeviceActivatePost(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const userCode = (form.get("user_code") ?? "").trim().toUpperCase();
    const decision = form.get("decision") ?? "approve";
    const user = this.readAuthenticatedSessionUser(request);
    if (!user) {
      return this.renderLoginForm({
        error: "Please sign in first.",
        authorize: null,
        ...(userCode ? { deviceUserCode: userCode } : {}),
      });
    }
    if (!this.verifyCsrf(request, form.get("_csrf"))) {
      return renderHtmlPage({
        title: "Authorize device",
        subtitle: "CSRF check failed.",
        bodyHtml: `<p class="error">Please reload /oauth/device and try again.</p>`,
      });
    }
    if (decision === "deny") {
      this.db.denyOidcDeviceCode(userCode);
      return renderHtmlPage({
        title: "Device denied",
        subtitle: "Authorization was denied.",
        bodyHtml: `<p class="note">You can close this tab.</p>`,
      });
    }
    const ok = this.db.authorizeOidcDeviceCode(userCode, user.id, new Date().toISOString());
    if (!ok) {
      return renderHtmlPage({
        title: "Authorize device",
        subtitle: "Device code could not be authorized.",
        bodyHtml: `<p class="error">Code "${escapeHtml(userCode)}" is invalid, expired, or already used.</p>`,
      });
    }
    return renderHtmlPage({
      title: "Device authorized",
      subtitle: "You can return to your terminal now.",
      bodyHtml: `<p class="ok">Authorized for ${escapeHtml(user.email)}.</p>`,
    });
  }

  private async handleUserInfo(request: Request): Promise<Response> {
    const authHeader = request.headers.get("authorization");
    const match = authHeader ? /^Bearer\s+(\S+)$/iu.exec(authHeader) : null;
    const token = match?.[1];
    if (!token) {
      return oauthErrorResponse("invalid_token", "Missing bearer token", 401);
    }
    const principal = await this.crypto.verifyClientBearerToken(token);
    if (!principal) {
      return oauthErrorResponse("invalid_token", "Invalid or expired bearer token", 401);
    }
    return jsonResponse({
      sub: principal.subject,
      ...(principal.email
        ? { email: principal.email, email_verified: false, preferred_username: principal.email }
        : {}),
      ...(principal.name ? { name: principal.name } : {}),
    });
  }

  private async handleRevoke(request: Request): Promise<Response> {
    const params = await this.readFormOrJsonParams(request);
    if (params.token) {
      this.db.revokeOidcRefreshToken(sha256Hex(params.token), new Date().toISOString());
    }
    return new Response(null, { status: 200 });
  }

  private handleLogout(request: Request, url: URL): Response {
    const cookies = parseCookies(request.headers.get("cookie"));
    const rawSession = cookies.get(SESSION_COOKIE_NAME);
    if (rawSession) {
      this.db.deleteOidcSession(sha256Hex(rawSession));
    }
    const clearedCookie = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${this.isHttpsPublic ? "; Secure" : ""}`;
    const postLogout = url.searchParams.get("post_logout_redirect_uri");
    if (postLogout && this.isAllowedLogoutRedirect(postLogout)) {
      return new Response(null, {
        status: 302,
        headers: {
          location: postLogout,
          "set-cookie": clearedCookie,
          "cache-control": "no-store",
        },
      });
    }
    const res = renderHtmlPage({
      title: "Signed out",
      subtitle: "Your browser session has been signed out.",
      bodyHtml: `<p class="note"><a href="/oauth/login">Sign in again</a></p>`,
    });
    const headers = new Headers(res.headers);
    headers.append("set-cookie", clearedCookie);
    return new Response(res.body, { status: 200, headers });
  }

  private isAllowedLogoutRedirect(target: string): boolean {
    if (NATIVE_REDIRECT_URIS.has(target)) return true;
    try {
      const origin = new URL(target).origin;
      if (origin === new URL(this.config.publicUrl).origin) return true;
      if (this.config.hostedAppUrl && origin === new URL(this.config.hostedAppUrl).origin)
        return true;
      if (this.config.allowedWebOrigins.includes(origin)) return true;
      return origin.startsWith("http://127.0.0.1:") || origin.startsWith("http://localhost:");
    } catch {
      return false;
    }
  }
}
