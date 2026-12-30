# T3 Connect Relay

> [!NOTE]
> Sign in to T3 Connect from the app under Settings > Sharing & access.

The relay is the hosted control plane for T3 Connect. It helps clients discover and connect to
remote environments, manages the cloud-side records needed for those connections, and delivers
optional mobile notifications and Live Activities.

The relay is intentionally not in the hot path for normal T3 Code traffic. After a client connects,
regular API and WebSocket traffic goes directly between that client and the selected environment.
See the [T3 Connect architecture note](../../docs/internals/06_t3-connect.md) for the larger system
design.

## Responsibilities

The relay currently owns:

- Linking T3 Code environments to a cloud account.
- Provisioning and tracking managed environment endpoints.
- Issuing short-lived credentials used to connect clients to linked environments.
- Listing linked environments and registered mobile devices for an account.
- Registering mobile notification preferences and APNs or FCM tokens.
- Receiving published agent activity and delivering notifications or Live Activity updates.
- Persisting relay state and exposing relay-specific traces for diagnostics.

The environment server and relay have separate credentials and trust boundaries. Read
[Environment Authentication Profile](../../docs/internals/04_environment-auth.md) before changing token,
credential, or authorization behavior.

## Code Map

- [`alchemy.run.ts`](./alchemy.run.ts) defines the deployed Alchemy stack.
- [`src/worker.ts`](./src/worker.ts) wires Cloudflare bindings, runtime layers, queues, and HTTP APIs.
- [`src/http/Api.ts`](./src/http/Api.ts) contains the relay HTTP handlers and authentication
  boundaries.
- [`src/environments`](./src/environments) contains environment linking, credentials, endpoint
  provisioning, and connection flows.
- [`src/agentActivity`](./src/agentActivity) contains mobile device registration, activity state,
  APNs and FCM delivery, and queue processing.
- [`src/auth`](./src/auth) contains relay token and DPoP proof handling.
- [`src/persistence/schema.ts`](./src/persistence/schema.ts) defines persisted relay state. Keep
  schema and migration changes together.

Shared request and response schemas live in
[`packages/contracts/src/relay.ts`](../../packages/contracts/src/relay.ts). Shared client-side relay
calls live in
[`packages/client-runtime/src/relay/managedRelay.ts`](../../packages/client-runtime/src/relay/managedRelay.ts).

## Working Locally

Install dependencies from the repository root, then run relay-focused checks from this directory:

```sh
vp install
cd infra/relay
vp test run
```

To run a smaller test set while iterating:

```sh
vp test run stories/AuthAndLinking.story.ts
```

Story suites (`stories/*.story.ts`) boot the real relay runtime (`src/runtime.ts`) via
`testkit/story/Story.ts` against migrated in-memory Postgres (`PGlite`) and real SQLite
`HookInboxStore`, faking only external boundaries (`IdentityProvider`, Cloudflare,
APNs/FCM/T3 Chat/Axiom HTTP).

To run the opt-in live E2E suite against a real deployed personal/preview stage (Cloudflare +
PlanetScale + Clerk, hard-guarded against `prod`):

```sh
RELAY_LIVE_URL=https://relay-dev-$USER.<your-zone> CLERK_SECRET_KEY=sk_test_... \
  vp run --filter t3code-relay test:live
```

Pass `RELAY_LIVE_CLERK_USER_ID` (required when `CLERK_SECRET_KEY` is a `sk_live_*` key, so live
Clerk never receives ephemeral user create/delete webhooks) or `RELAY_LIVE_CLERK_TOKEN`. With a
`sk_test_*` key, omitting both mints and deletes an ephemeral Clerk user. Set `RELAY_LIVE_DEPLOY=1`
(with Alchemy stage env configured) to run a full Alchemy deploy → verify → destroy cycle
(`NO_DESTROY=1` keeps the stage for debugging).

Use your own user, never the one the deploy workflow uses: a tunnel your run leaves behind counts
against that user's limit and can block deploys. Local runs all link the same environment, so run one
at a time per user and stage.

Before considering a change complete, run the repository-wide checks from the root:

```sh
vp run check
```

Backend changes should include tests. Prefer testing the real business logic with external
dependencies represented at their boundary rather than mocking internal behavior.

## Deployment

The relay deploys with the Alchemy CLI (`vp run --filter t3code-relay deploy` is `alchemy deploy`
in this directory):

```sh
vp run --filter t3code-relay deploy
```

The stack provisions the Cloudflare Worker and queues, managed endpoint resources, database
connectivity, and relay tracing resources. Copy [`infra/relay/.env.example`](./.env.example) to
`infra/relay/.env` and fill in the deployment-specific values before deploying. Alchemy loads that
file from the relay directory. Runtime secrets include Clerk, APNs, and optional FCM credentials. Set
`APNS_ENABLED=false` for an Android-only development deployment without Apple credentials. Production adopts
the configured API and tunnel DNS zones as retained Cloudflare resources. Personal stages reference
the production-owned zones.

Secrets in the stack's Alchemy state are sealed with the KMS key from
[`infra/state-key`](../state-key/README.md), so deploying or reading them needs AWS credentials
allowed to use it: your AWS SSO session locally, and in CI the role named by each GitHub
environment's `ALCHEMY_STATE_ROLE_ARN` variable. Stages that set `RELAY_HYPERDRIVE_ID` skip this key
and need no AWS credentials.

The `prod` Alchemy stage owns the retained PlanetScale database and is the shared hosted relay for
stable and nightly clients. Every other stage references that database and provisions an isolated
PlanetScale branch and runtime role for local development, so deploy `prod` before creating
developer stages:

```sh
vp run --filter t3code-relay deploy -- --stage prod
vp run --filter t3code-relay deploy -- --env-file .env.local
```

Alchemy defaults personal deployments to the `dev_$USER` stage. Relay custom domains apply the same
DNS-safe sanitization as Alchemy physical resource names, so `prod` uses
`relay.<RELAY_API_ZONE_NAME>` and `dev_julius` uses
`relay-dev-julius.<RELAY_API_ZONE_NAME>`. Managed environment endpoints are provisioned below
`RELAY_TUNNEL_ZONE_NAME`, which may be a different Cloudflare zone. Production tunnel hostnames use
`prod-<digest>.<RELAY_TUNNEL_ZONE_NAME>`; personal stages use
`<stage>-<digest>.<RELAY_TUNNEL_ZONE_NAME>`. `RELAY_DOMAIN` remains available as an explicit API
domain override.

The stack's `PublishClientConfig` action ([`src/clientConfig.ts`](./src/clientConfig.ts)) writes the
deployed relay URL and tracing configuration into the repository-root `.env`, so subsequent source
builds point at the relay that was just deployed without copying values manually. It runs only when
one of those outputs changed, and `T3CODE_RELAY_CLIENT_CONFIG_ENV` redirects it to another file.

### Deployment with existing Postgres

The relay can bind an existing Cloudflare Hyperdrive configuration backed by operator-managed
Postgres. This path uses the same Worker, queues, tunnel bindings, and schema as the hosted relay.
Use a separate Alchemy stage such as `fork`. Each stage needs its own database and API origin.

1. Migrate an empty relay database with `vp run --filter t3code-relay migrate:postgres`. Supply
   `RELAY_DATABASE_URL` in the command environment through your secret manager, using a database
   role with schema permissions. Run migrations once per database at a time and before upgrading
   the Worker. Use a separate runtime role with read/write access to the relay tables. The Worker
   queries new columns as soon as it runs, so an upgrade that skips this step fails: for example,
   `20261222070621_managed_endpoint_connector_token` and
   `20261222110928_agent_activity_proof_window` must be applied before the Worker that uses them.
2. Point a Hyperdrive configuration in your Cloudflare account at that database with caching
   disabled. Set `RELAY_HYPERDRIVE_ID` to its configuration ID in the relay's deployment env.
   Alchemy looks up this binding and leaves the database and Hyperdrive lifecycle with the operator.
3. Set `RELAY_API_ZONE_NAME`, `RELAY_TUNNEL_ZONE_NAME`, and `RELAY_DOMAIN` to your own DNS zones and
   relay hostname. The stage adopts the zones in your Cloudflare account. Configure your Clerk
   and APNs settings using the [Connect setup runbook](../../docs/operations/02_connect-setup.md#fork-operated-connect).
4. Deploy with `vp run --filter t3code-relay deploy -- --stage fork`. Preserve the stage's Alchemy
   state across deploys since it includes the relay signing key. Use the output Worker URL in your
   client build profile. This deployment path leaves the repository-root client env file alone.

Relay tracing and mobile Observe are opt-in. Set `RELAY_OBSERVABILITY_DATASET_PREFIX` to your own
lowercase prefix, such as `my-fork`, and configure your Axiom account. The relay scopes its ingest
tokens to the resulting trace, log, and metric datasets. To enable client tracing, use the trace
endpoint, dataset, and ingest-only token from the stack outputs in your client build. For mobile
Observe, set `T3CODE_MOBILE_OBSERVE_URL` to `/v1/mobile/observe` on the fork relay's HTTPS origin.
When updating an existing upstream-managed observability stage manually, set the prefix to
`t3-code` to keep its datasets. Upstream deployment CI passes that prefix explicitly.

To exercise the configuration and backend locally without provider credentials, run the
`deploymentConfig`, `EnvironmentLinks`, `Api`, `OidcAccessTokens`, `AccountDeletion`,
`AgentActivityPublisher`, and `ApnsClient` tests. The database fixture applies the shipped
migrations to disposable Postgres in PGlite. The OIDC fixture supplies discovery, public keys, and
signed tokens for a local relay token exchange. The tests simulate Clerk, Cloudflare, and APNs
at their boundaries.

### Deployment CI

The relay is versioned separately from client releases. `.github/workflows/deploy-relay.yml` plans
the `prod` stage on every push to `main`; when Alchemy detects changes (or `force` is set on
`workflow_dispatch`), it deploys the persistent `staging` stage (using the un-gated `relay-staging`
GitHub environment) and runs `test:live` against it before deploying `prod`. Stable and nightly
release builds both resolve their static public config from the `production` GitHub environment.
Labeling a same-repository PR `relay:preview` deploys a `pr-<number>` stage, verifies it with
`test:live`, and the cleanup workflow tears it down; see
[`relay-preview.yml`](../../.github/workflows/relay-preview.yml). Developers can deploy personal
non-production stages locally with any stage name other than `prod`.

The repository must define these Actions variables shared by relay deployments:

- `CLOUDFLARE_ACCOUNT_ID`
- `PLANETSCALE_ORGANIZATION`
- `AXIOM_ORG_ID`

The repository must define these Actions secrets shared by relay deployments:

- `CLOUDFLARE_API_TOKEN`
- `PLANETSCALE_API_TOKEN_ID`
- `PLANETSCALE_API_TOKEN`
- `AXIOM_TOKEN`

The `production` GitHub environment must define these Actions variables:

- `ALCHEMY_STATE_ROLE_ARN`, the `production` role from `infra/state-key` (also set on
  `relay-staging`, `relay-preview` and `relay-preview-cleanup` with their own roles)
- `RELAY_API_ZONE_NAME`
- `RELAY_TUNNEL_ZONE_NAME`
- `RELAY_DOMAIN` if overriding the derived production relay domain
- `RELAY_ALERT_NOTIFIER_ID`, the Axiom notifier that relay alerts page. Without it the deployment
  creates no monitors or health dashboard. See
  [Relay alerts](../../docs/operations/05_relay-observability.md#alerts).
- `RELAY_WARNING_NOTIFIER_ID`, optional, the Axiom notifier for relay warnings
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_AUDIENCE`
- `CLERK_JWT_TEMPLATE`
- `APNS_ENVIRONMENT`
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_BUNDLE_ID`

The `production` GitHub environment must define these Actions secrets:

- `CLERK_SECRET_KEY`
- `APNS_PRIVATE_KEY`
- `FCM_SERVICE_ACCOUNT` when Android push is enabled
- `T3CHAT_LINK_SECRET`, optional, shared with T3 Chat's `T3CODE_LINK_SECRET`. Without it the
  T3 Chat account link is off. Local and preview stages can set `T3CHAT_URL` to point
  at another T3 Chat deployment; production uses `https://t3.chat`.

The account-scoped repository credentials are consumed by Alchemy while provisioning relay stages; they
are not bound into the relay Worker. The production deployment uses an Axiom personal access token,
so `AXIOM_ORG_ID` must accompany `AXIOM_TOKEN`. The release workflow reads the production relay's
derived public URL and Clerk publishable key from the same environment for downstream desktop, CLI,
and hosted web builds.

See:

- [T3 Connect setup](../../docs/operations/02_connect-setup.md) for Clerk keys, JWT templates, and sign-up restrictions.
- [Relay Observability](../../docs/operations/05_relay-observability.md) for deployment tracing and diagnostics.
- [T3 Connect architecture](../../docs/internals/06_t3-connect.md) for environment linking and trust boundaries.
