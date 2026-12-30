# CCloud troubleshooting

A CCloud connection passes through four stages:

1. **This device** reaches CCloud over the internet.
2. **CCloud** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **CCode on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details** (**What went wrong** on mobile)—the first failed stage identifies the cause below. On the host itself, run `t3 connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

CCloud could not reach the host's tunnel (host is asleep/offline, CCode isn't running, or outbound port 7844 is blocked).

1. Confirm the host is awake and running CCode.
2. Run `t3 connect status` on the host.
3. If the host was offline for 7+ days on an older version, start and update CCode on the host to recreate its tunnel.

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass CCloud by adding a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but CCode does not answer

The tunnel is up, but CCode didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `T3CODE_HOST` bound only a non-loopback IP).

Restart CCode on the host (`t3 service restart` for a background service) and run `t3 connect status`.

## CCode on the host returned an error

The host answered but couldn't complete the request. A full disk on the host is one cause.

1. Check that the host has free disk space.
2. Restart CCode on the host (`t3 service restart` for a background service).
3. If it keeps failing, copy the diagnostics from **Details** and look for the trace ID in CCode's log on the host.

## The CCloud address does not resolve or answer

The host's CCloud address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `t3 connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address is missing from public DNS, wait: the host asks CCloud to publish it again after 5 minutes, and it can take 30 more to appear everywhere.
4. If the address no longer points to this host, re-link it: toggle **CCloud** off and on in **Settings → Sharing & access**, or run `t3 connect link` and restart the server.

## This device can't reach CCloud

If the app says **CCloud did not answer in time**, CCloud itself may be slow. Wait a few minutes while CCode retries.

If it keeps failing, or the app says **This device can't reach CCloud**, check the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: Sign in to the same CCloud account on both sides (on host: `t3 connect logout && t3 connect`).
- **CCloud disabled on host**: Turn on **Settings → Sharing & access → CCloud** or run `t3 connect`.
- **Link not yet applied**: Restart CCode on the host (`t3 service restart` or restart desktop app).
- **Expired session**: Sign out of CCloud and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `t3 auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).
- **Machine limit reached**: Deregister an unused host or [link a paid T3 Chat account](./remote-access.md#more-machines-with-t3-chat), then restart the host.

## The clock is off

CCloud uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older CCode

Update CCode on the host machine ([Updating CCode](./updating.md)).

## CCloud returned an error

| Error                                            | Fix                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` / tunnel limit | Deregister an unused host or link a paid T3 Chat account, then restart the host.                                              |
| `auth_invalid` / `invalid_bearer`                | Run `t3 connect login` (or `t3 connect logout && t3 connect`), then restart the server.                                       |
| Expired or invalid link proof                    | Sync system clock, update CCode, and restart.                                                                                 |
| HTTP 403 (unrecognized)                          | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                            | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`t3 service restart` or restart `t3 serve`). If CCode stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

Open an issue on [GitHub](https://github.com/pingdotgg/t3code/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `t3 connect status` on the host
- Trace ID (if shown)
- `~/.t3/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)
