# T3 Connect setup

Deployment and client configuration for T3 Connect. See [T3 Connect](../internals/06_t3-connect.md) for trust boundaries and [infra/relay/README.md](../../infra/relay/README.md#deployment) for relay provisioning.

## Public application configuration

T3 Connect is disabled in a fresh clone. Copy `.env.example` to `.env` for production, or set these public identifiers in `.env` / `.env.local` (process env > `.env.local` > `.env`):

```dotenv
T3CODE_CLERK_PUBLISHABLE_KEY=<publishable key>
T3CODE_CLERK_JWT_TEMPLATE=<JWT template name>
T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=<public OAuth application client ID>
T3CODE_RELAY_URL=https://relay.example.com
```

`CLERK_SECRET_KEY` belongs only in relay secrets, never in client config. Client and bundled-server builds embed these values at build time; EAS preview/production environments need the publishable key, JWT template, and relay URL.

## Fork-operated Connect

Run the existing relay Worker in your own Cloudflare account, backed by your Postgres database.
Choose a self-hosted OpenID Connect issuer or a Clerk instance you control for Connect accounts.
Local environment pairing and coding-provider credentials have their own stores.

1. Configure [self-hosted OIDC](#self-hosted-oidc) or [Clerk](#clerk-setup). Use the same identity
   provider for the relay and each of its clients.
2. Follow the [existing-Postgres deployment instructions](../../infra/relay/README.md#deployment-with-existing-postgres).
   Serve the production web build at your hosted app origin so the CLI can open its `/connect`
   page when using Clerk. Set `T3CODE_HOSTED_APP_URL` to that origin and `T3CODE_RELAY_URL` to the
   Worker's origin.
3. To opt the fork's nightly desktop build in, set `RELAY_URL` and `HOSTED_APP_URL` in the
   `fork-release` environment alongside either `OIDC_ISSUER`, `OIDC_WEB_CLIENT_ID`,
   `OIDC_DESKTOP_CLIENT_ID`, and `OIDC_CLI_CLIENT_ID`, or `CLERK_PUBLISHABLE_KEY`,
   `CLERK_JWT_TEMPLATE`, and `CLERK_CLI_OAUTH_CLIENT_ID`. An empty set keeps the existing build
   configuration. A partial or mixed set fails the build.

Existing Connect links belong to their original relay and identity provider. To move an environment,
unlink it and sign out of Connect while the original profile is still active. On CLI hosts use
`t3 connect logout` to clear the stored OAuth credential. Switch the build or runtime configuration,
sign in with the new provider, and link the environment again. Phones register their notification
and Live Activity tokens after signing in to the new account.

### Self-hosted OIDC

Use an HTTPS OIDC issuer with OpenID discovery and a JWKS endpoint reachable by the relay and
clients. Enable authorization code with
S256 PKCE for the public clients. Use a stable subject shared across the clients for each user and
configure their JWT access tokens to include a dedicated relay audience. The relay accepts RFC 9068
`at+jwt` tokens and Keycloak-style JWTs with the `Bearer` token type. Configure the audience on the
issuer. Clients send the access token and the relay verifies its signature, issuer, audience,
expiration, and token type before deriving the account ID from the issuer and subject.
[RFC 9068](https://www.rfc-editor.org/rfc/rfc9068.html#section-4)

Set `OIDC_ISSUER` and `OIDC_AUDIENCE` on the relay and `T3CODE_OIDC_ISSUER` on the clients. The
configured issuer must match its discovery document and token issuer exactly. Set the public client
IDs in `T3CODE_OIDC_WEB_CLIENT_ID`, `T3CODE_OIDC_DESKTOP_CLIENT_ID`,
`T3CODE_OIDC_MOBILE_CLIENT_ID`, and `T3CODE_OIDC_CLI_CLIENT_ID` for the builds that use them.
Register `<web origin>/oidc/callback` for each web origin and `http://127.0.0.1:34338/callback` for
the CLI. The fork's Electron redirect is `t3code-fork://app/oidc/callback`. The standard Electron
schemes use `t3code://app/oidc/callback` in releases and `t3code-dev://app/oidc/callback` in development.
For mobile, register `t3code://oidc/callback`, `t3code-preview://oidc/callback`, or
`t3code-dev://oidc/callback` for the app variant you build.
Allow the web origins to read discovery metadata and call the token endpoint. For SSH and headless
hosts, enable device authorization for the CLI client and advertise `device_authorization_endpoint`
in discovery.
Enable refresh tokens if clients need sessions that outlive the access token.

Use your issuer’s account administration for OIDC accounts. The Clerk deletion webhook applies
to Clerk deployments. An issuer-side deletion does not automatically remove the user's relay data.
Revoke that user's environment links at the relay as part of deprovisioning. The relay can accept
already issued access tokens until they expire.

### iOS Live Activities

Use a push-capable Apple Developer team and a signed iOS build. On the relay set `APNS_ENABLED=true`,
`APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_BUNDLE_ID` and `APNS_ENVIRONMENT`, and supply `APNS_PRIVATE_KEY`
as a relay secret. Use the main iOS app's bundle ID and the APNs environment in its signed
entitlements. The relay sends through APNs using the app's Live Activity topic.

For a separately signed app, set `T3CODE_IOS_APPLE_TEAM_ID` and `T3CODE_IOS_BUNDLE_IDENTIFIER` in
the iOS build. Register the app, its widget and share extensions, and app groups with that team.
For Clerk builds, set `T3CODE_CLERK_IOS_RELYING_PARTY` to the Clerk Frontend API hostname and
register the new Apple team and bundle ID in Clerk for associated domains and passkeys. Use a
native rebuild for changes to those identifiers or entitlements. Personal Team builds omit the
widget extension.

## Clerk setup

### CLI OAuth application

Create a public OAuth application in Clerk (authorization code + PKCE):

1. Redirect URI: `http://127.0.0.1:34338/callback`
2. Scopes: `openid`, `profile`, `email`, `offline_access`
3. Enable **Device authorization grant** (required for headless/SSH login; Clerk enables it per account on request).
4. Set `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` to its public client ID.

### JWT template

Create a Clerk JWT template named `t3-relay` with `{ "aud": "t3-code-relay" }`. Set `T3CODE_CLERK_JWT_TEMPLATE=t3-relay` on clients and `CLERK_JWT_AUDIENCE=t3-code-relay` on the relay.

### Desktop OAuth redirects

Enable Clerk's Native API, add `t3code-dev://app/` and `t3code://app/` to the SSO redirect allowlist, and add `t3code-dev://app` and `t3code://app` to `allowed_origins` via `PATCH https://api.clerk.com/v1/instance` (preserving existing entries).

### Android native sign-in redirects

In Clerk **Native applications > Allowlist for mobile SSO redirect**, allow each variant's callback:

| Variant     | Callback                                      |
| ----------- | --------------------------------------------- |
| Development | `clerk://com.t3tools.t3code.dev.callback`     |
| Preview     | `clerk://com.t3tools.t3code.preview.callback` |
| Production  | `clerk://com.t3tools.t3code.callback`         |

### Restricting sign-ups

Use Clerk's allowlist or Restricted mode for new sign-ups (an enabled empty allowlist blocks all sign-ups). Ban the account in Clerk to revoke existing sessions.

### Account deletion webhook

Under Clerk **Webhooks**, add an endpoint at `https://<relay domain>/v1/webhooks/clerk` subscribed to `user.deleted`, and set its signing secret as `CLERK_WEBHOOK_SIGNING_SECRET` on the relay. Deleting a user in Clerk then records the deletion, and the relay's five-minute cron tears down their managed tunnels and deletes their relay rows, retrying until a pass succeeds after the user's relay tokens have expired. Each deletion is a row in `relay_account_deletions`: pending while `completed_at` is null (`attempts` climbing means it keeps failing), then kept as the record of which account was deleted and when. Before restoring the relay database from a backup, export `relay_account_deletions`: the backup may predate some requests. After the restore, insert the exported rows that are missing, then set `completed_at` back to null on every row so the restored data is deleted again. Without the secret the route answers 404.

Each deletion whose `user.deleted` event carries the user's primary email address gets a notice once it completes, saying the account's data will be gone within 30 days. The address is kept in `notify_email` only until then. The relay sends through Cloudflare Email Sending from `noreply@mail.<RELAY_API_ZONE_NAME>`. The `prod` stage creates that sending subdomain, and every other stage sends from it, so those stages can send only after `prod` has deployed it. A notice that keeps failing is retried on each sweep and given up after a day; `notify_email` is cleared either way.

## Android FCM push setup

The relay sends Android push notifications directly via FCM HTTP v1 (no Expo Push account required):

1. Register each Android package (`com.t3tools.t3code.{dev,preview}` / `com.t3tools.t3code`) in Firebase and download `google-services.json`.
2. Pass `T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/abs/path/google-services.json` when prebuilding/building locally or as an EAS file variable (available to fingerprint generation as well).
3. Enable the FCM API and store the Firebase service-account JSON only in the relay's `FCM_SERVICE_ACCOUNT` secret (never in EAS app env or the repo). Set `APNS_ENABLED=false` for an Android-only relay stage.
4. For local smoke/watch verification without deploying a relay, use `vp run push:android:smoke` and `vp run push:android:watch` from `infra/relay`.

## Desktop passkeys

For a signed macOS build (`com.t3tools.t3code`):

1. Create an explicit macOS App ID with **Associated Domains** and a matching distribution provisioning profile.
2. In Clerk Native API settings, add an iOS app with the same Apple Team ID and bundle ID, and verify `https://<frontend-api>/.well-known/apple-app-site-association` includes `<TEAM_ID>.com.t3tools.t3code`.
3. Configure signing per [Apple signing and notarization](./03_release.md#apple-signing-and-notarization-macos). Local signed builds use `T3CODE_APPLE_TEAM_ID`, `T3CODE_MACOS_PROVISIONING_PROFILE`, and optionally `T3CODE_CLERK_PASSKEY_RP_DOMAINS`. Bump the build version after changing Associated Domains so macOS refreshes cached Shared Web Credentials.

Unsigned `dev:desktop` cannot exercise passkeys. For renderer HMR with passkeys, launch an installed signed build against `vp run dev:web`:

```sh
VITE_DEV_SERVER_URL=http://127.0.0.1:5733 T3CODE_PORT=13773 \
  "/Applications/T3 Code (Alpha).app/Contents/MacOS/T3 Code (Alpha)"
```

## Self-hosted all-in-one server (`infra/connect`)

For personal deployments without Cloudflare, Clerk, or external databases, `infra/connect` runs the control plane, built-in OIDC provider, built-in WebSocket reverse tunnel (`t3_relay`), webhook holding, and optional APNs/FCM push delivery in a single Node 26 process backed by `node:sqlite`.

See [`infra/connect/README.md`](../../infra/connect/README.md) for deployment steps, reverse-proxy wildcard TLS configuration, and user management commands (`user create`, `invite create`, `env-snippet`). Clients built with the printed `T3CODE_RELAY_URL` and `T3CODE_OIDC_*` variables automatically use the built-in relay tunnel when `/.well-known/oauth-authorization-server` advertises `managed_endpoint_provider: "t3_relay"`.
