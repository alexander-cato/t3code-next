# Remote access

Drive CCode from your phone, browser (`app.t3.codes`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## Existing T3 installations in the fork

In CCode, open **Settings → Environments → Existing T3 installations**, or choose
**Import or connect an existing T3 installation** during setup.

- **Import once** makes an independent copy of projects, conversations, attachments, themes,
  portable saved secrets, provider settings, and app preferences. Close the source app and let
  unfinished agent work settle first. Select its CCode home or `userdata` folder, then choose
  **Import and restart**. The fork keeps its own app identity and connection credentials.
  Imported scheduled tasks, PR watches, and automatic thread resumes start off, including
  per-project overrides. Turn back on the ones you want in Scheduled tasks, Settings, or the
  thread after importing, or use Keep connected to keep them running without making a copy.
  **Restore previous fork data** reverses an import and keeps a backup of the current data.
- **Keep connected** uses one running environment from both apps. Create a pairing link in the
  host's **Sharing & access** settings and use **Connect existing environment** in the other app.
  Changes to projects, conversations, provider settings, tasks, and running agents appear in
  both apps. The host must stay running. Remove the connection under Environments to stop
  using shared data.

The connected host runs the backend. To use the fork's backend changes in both apps, first
import into the fork, then connect the other app to the fork's environment. Otherwise, connect
from the fork to the existing install's environment. App preferences are copied during an
import, and remain local afterward. Browser sign-ins, OS permissions, CCloud authorization,
and saved connection credentials stay under each app's controls and may require setup again.

## CCloud (recommended)

CCloud links your host to your other devices without router port-forwarding. This needs no setup. If you turn on [local network access](./background-service.md#local-network-access), the desktop and mobile apps connect directly when they can reach the host over your LAN or Tailscale, which is faster and allows attachments up to 2 GB. On Windows, allow CCode when Windows Firewall asks.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **CCloud**. Closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray** on Windows or Linux; then CCode keeps running in the system tray until you choose **Quit** from the tray icon. Use the [background service](./background-service.md) for unattended access.
- **CLI / headless host**: Run `t3 up` (or `t3 connect` / `t3 up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `t3 status [--json]`.
- **Other devices**: Sign in to the same CCloud account. Every environment on the account is added and connects by itself. To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

On Linux, **Keep running in tray** needs a desktop with a system tray. Without one, closing the window quits CCode.

While CCode is hidden in the tray, it can still notify you when a thread finishes or needs you. If notifications are off, choose **Turn on notifications** next to the setting.

### Who runs CCloud

CCloud is CCode's name for the hosted sign-in, relay, and tunnels. By default, CCode uses the service operated by T3 Tools, which makes the upstream T3 Code. T3 Tools holds that account and its data, and its sign-in pages and emails may use the names T3 Code and T3 Connect. The upstream T3 Code phone app and `app.t3.codes` also call this service T3 Connect; sign in there with the same account. A build configured for a [self-hosted server](../../infra/connect/README.md) uses that server instead.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your CCloud account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
t3 connect --for you@example.com
```

Save the code the command prints. You can close the terminal. In the CCode desktop app, click the CCloud notification to review the request. The machine supplies its own name. Only select **Add machine** if the code matches the one you saved. The background service connects it automatically.

Closing the notification, selecting **Not now**, or rejecting a request mutes join notifications for this account on this desktop for 24 hours. Requests made during that time stay silent. To turn off these notifications, go to **Settings → General → Notifications → CCloud join requests**.

To review pending requests on any signed-in device, open your account menu → **CCloud**. Requests last up to 7 days and can expire earlier if the list fills up. If your request disappears before you approve it, run the command again and compare the new code.

Run `t3 connect request status` to check progress or `t3 connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments** (on mobile, open it and tap its name; tap its icon to change that), run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your CCloud account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `t3 auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `t3 auth connect-device revoke <code>`.

### More machines with T3 Chat

Free CCloud accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

### Managed CCloud with pinned TLS

Pinned TLS uses CCloud to discover the host and open a WebSocket carrier. The client and host
authenticate each other with TLS 1.3 inside that carrier. The browser on the client machine and
the app on the host each use HTTP on loopback.

1. Prepare a self-signed environment TLS certificate, a dedicated client CA, and a client TLS
   certificate and key for each device. Keep each private key on its own machine. Give clients
   the public environment certificate, environment ID, and expected managed hostname through
   an independently trusted channel such as an already trusted SSH connection.
2. If the host already uses CCloud, turn off **Hold webhooks while offline** to clear the
   relay's pending webhook deliveries. On the host, run `t3 connect link`.
   Start or restart the host with the TLS files configured and CCode bound to loopback.

   ```sh
   T3CODE_CONNECT_TLS_CERT=/path/to/environment.pem \
   T3CODE_CONNECT_TLS_KEY=/path/to/environment.key \
   T3CODE_CONNECT_TLS_CLIENT_CA=/path/to/client-ca.pem \
   t3 serve --host 127.0.0.1 --port 3773
   ```

3. On the client, run `t3 connect login` and `t3 connect discover`. Use discovery to find the
   linked host. Confirm the information using your trusted channel before adding the host to
   `connect-tls.json` in your CCode home (usually `~/.t3`). On Unix, set the file mode to `0600`.

   ```json
   {
     "environments": {
       "YOUR_ENVIRONMENT_ID": {
         "origin": "https://your-managed-hostname.example",
         "environmentCert": "/path/to/environment.pem",
         "clientCert": "/path/to/device.pem",
         "clientKey": "/path/to/device.key"
       }
     }
   }
   ```

4. Run `t3 connect forward --environment YOUR_ENVIRONMENT_ID --port 9773` on the client.
   On the host, create a one-time link with
   `t3 auth pairing create --base-url http://127.0.0.1:9773`. Share it privately and open it
   in the client's browser while the forwarder is running.

The desktop app reads `connect-tls.json` when it starts and needs no forwarder. Restart it after
you edit the file, then add the environment with a pairing link created with
`--base-url https://your-managed-hostname.example`. In **Settings → Environments**, **Copy setup**
on a pinned environment copies its `connect-tls.json` entry with placeholder paths. In the mobile
app, tap the pinned environment under **CCloud** in **Settings → Environments**. Choose the
environment certificate PEM and the device's PKCS#12 identity (`.p12` or `.pfx`), then enter the
identity password and a pairing link for the managed hostname. Removing the environment from a
phone deletes its stored identity. Enrolling again requires a new pairing link. To revoke a lost
device's transport access, replace the client CA.

The forwarder closes on a discovery mismatch or failed initial handshake. Keep it running while
using the loopback URL. Hosted web cannot open the managed carrier directly. Pinned TLS uses
ordinary environment pairing. Managed webhook forwarding and cloud activity delivery are
unavailable with this mode.

## Self-managed Cloudflare tunnel with pinned TLS

Use `t3 tls-tunnel` when you manage the Cloudflare tunnel and want HTTP and WebSocket traffic
encrypted through the Cloudflare edge. Use a trusted host and client machine. Each end uses
local HTTP on loopback and the tunnel between the machines uses mutual TLS 1.3.

1. Prepare a self-signed TLS server certificate for the host and a dedicated client CA. Issue a
   TLS client certificate for each device. Keep private keys on their respective machines and
   distribute the host's public certificate through a trusted channel, such as a file transfer
   over an already trusted SSH connection. The client pins the full certificate. Renewing the host
   certificate requires distributing the new pin. Revoke application sessions in Sharing & access.
   To revoke transport access before a client certificate expires, replace the client CA and
   restart the ingress with the new trust material.
2. Run CCode on host loopback, for example `t3 serve --host 127.0.0.1 --port 3773`, and run:

   ```sh
   t3 tls-tunnel ingress --port 8773 --environment-port 3773 \
     --cert environment.pem --key environment.key --client-ca client-ca.pem
   ```

3. Set the public hostname's Cloudflare service to `http://127.0.0.1:8773` with WebSockets enabled.
   Keep the app port off public routes, including any managed CCloud hostname for this
   environment. The public hostname answers regular HTTP requests with `426 Upgrade Required`.
4. On the client machine, use a distinct local port for each environment and run:

   ```sh
   t3 tls-tunnel forward --port 9773 --endpoint https://t3.example.com \
     --cert device.pem --key device.key --environment-cert environment.pem
   ```

5. On the host, create a one-time link with
   `t3 auth pairing create --base-url http://127.0.0.1:9773`. Share the link privately, then open
   it in a browser on the client machine while the forwarder is running. Keep the forwarder running
   while using that local address. A failed certificate check or tunnel upgrade closes the connection.

The CLI forwarder is the TLS client. A desktop browser can use its local address. Hosted web, the
mobile app, and automatic CCloud discovery lack built-in support for this transport. Pairing and
session management for this tunnel use the running environment's standard one-time links.

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app).
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (CCloud or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, CCloud). CCode learns LAN and Tailscale routes from any host that has network access on. It reconnects over the route that worked last, then moves to a higher-priority route once that one is connected, so switching never interrupts your session. Reorder or add routes in **Settings → Environments** (**Add route**). On mobile, open the environment and hold a route to drag it; tap a route for its address and to remove it.

Routes CCode finds for a machine you added through CCloud still sign in through CCloud, so they stop working within an hour if CCloud is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through CCloud. The button appears only when the machine runs a CCode version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of CCloud, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

CCode learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). CCode downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `t3 auth session revoke <id>`.
- If you open the CCode app on the host itself while a server started over SSH uses the host's default CCode home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer CCode version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: CCode lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo t3 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the CCode server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two CCode machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS, Tailscale, or CCloud address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update CCode on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Review comments, terminal excerpts and page annotations come along when CCode is up to date on both machines. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update CCode on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access and its MCP address.

The switches below, such as **Require approval** and the managed tunnel, change every environment shown that allows it. A switch is off and says "Mixed" while environments differ; turning it on turns it on everywhere. Most phones can turn a tunnel off but not on again, so the app asks first.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments. The app names any environment where a client may still have access, so you can try again there. Clients that only look alike stay separate sessions, because CCode can't tell whether they are the same device. If a device you revoke is also listed as a separate client, revoke that one too.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from CCloud**: Open your account menu → **CCloud → Deregister** (or `t3 connect unlink` / `t3 connect logout` on CLI hosts). Your other devices drop it the next time they check your account, and keep any connection you added another way. Restarting the machine does not add it back: link it again to do that. Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same CCode home, **Open in** still works locally).

## Troubleshooting

See [CCloud troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
