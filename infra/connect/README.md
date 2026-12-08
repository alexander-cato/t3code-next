# Self-hosted T3 Connect

Run Connect on one VPS or home server. Node 26 runs the built-in OpenID Connect issuer, SQLite database, and WebSocket relay. T3 Code hosts open outbound connections to the relay. The relay terminates HTTPS for ordinary tunnel traffic, so operate it on a machine you trust. Pinned TLS keeps application traffic encrypted through the relay.

## Set up DNS and TLS

Point `connect.example.com` and `*.tunnels.connect.example.com` at the server. Use a TLS certificate that covers both names. Wildcard issuance requires a DNS challenge. Copy `.env.example` to `.env` in this directory and set `CONNECT_PUBLIC_URL` and `CONNECT_TUNNEL_BASE_DOMAIN` to your names.

## Start with Docker Compose

From `infra/connect`, copy `Caddyfile.example` to `Caddyfile` and update the hostnames. Place your certificate and key at `tls/fullchain.pem` and `tls/privkey.pem`, or set `CONNECT_TLS_DIR` to their directory. Restart Caddy after renewing the certificate so it loads the new files.

```sh
docker compose up -d --build
docker compose exec connect node infra/connect/src/cli.ts user create --email you@example.com
docker compose exec connect node infra/connect/src/cli.ts env-snippet
```

The `connect_data` volume holds the database and signing keys. Back it up together using a consistent SQLite snapshot or while Connect is stopped.

## Start with Node

Install the workspace dependencies from the repository root. Then run the following from `infra/connect`.

```sh
node --env-file=.env src/cli.ts user create --email you@example.com
node --env-file=.env src/cli.ts env-snippet
node --env-file=.env src/cli.ts start
```

Configure your TLS reverse proxy to forward both domains to `127.0.0.1:8787`, preserve the original Host header, and forward WebSocket upgrades.

## Configure T3 Code

Put the output of `env-snippet` into the T3 Code repository's `.env.local` before building web, desktop, and mobile. For a standalone T3 server or CLI, pass the same values in its runtime environment. For a separate browser deployment, add its origin to `CONNECT_ALLOWED_WEB_ORIGINS`. To serve the web build from the Connect process, mount it at `CONNECT_WEB_DIST_DIR`, set `CONNECT_HOSTED_APP_HOST` to its own hostname, and configure TLS and proxying for that hostname.

Check that `https://connect.example.com/.well-known/oauth-authorization-server` returns `"managed_endpoint_provider": "t3_relay"`. Sign in with the local user, link your environment with a managed tunnel, and open that environment from another network. Existing deployments should follow the [cutover steps](../../docs/operations/02_connect-setup.md#fork-operated-connect).

To use an external issuer, set `CONNECT_EXTERNAL_OIDC_ISSUER` and `CONNECT_EXTERNAL_OIDC_AUDIENCE` and substitute your registered client IDs for the built-in IDs printed by `env-snippet`. The [OIDC setup](../../docs/operations/02_connect-setup.md#self-hosted-oidc) lists the client callbacks.

## Manage local users

- `user create --email <email>` creates a user and prompts for a password.
- `user list` lists the accounts.
- `user reset-password --email <email>` updates the password.
- `user delete --email <email>` removes the account.
- `invite create --ttl 24h` prints a single-use registration link. The TTL defaults to 24 hours.
