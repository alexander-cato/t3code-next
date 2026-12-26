# Running CCode in the background

Run CCode as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `t3` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                   |
| --------------------------------------- | --------------------------------------------------------- |
| Set up access from other devices        | `t3 up`                                                   |
| Check how other devices reach it        | `t3 status`                                               |
| Install and start (or repair)           | `t3 service install`                                      |
| Check status and log path               | `t3 service status`                                       |
| Update to a newer release               | `t3 update`                                               |
| Restart                                 | `t3 service restart`                                      |
| Stop and remove from startup            | `t3 service uninstall`                                    |
| Remove service, launcher, and downloads | `t3 uninstall` (keeps `~/.t3/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `t3 pair` or `t3 up` on the host to connect a device.
- `t3 update` asks before restarting (pass `--yes` in scripts). Pin a version with `t3 update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Update the desktop app between turns

If the desktop app hosts your server, open the downloaded update from the sidebar and choose **Update this app when idle**. This schedules only the desktop update. The app waits for its connected local environments to finish work, including queued turns and pending requests, then waits another ten seconds. Click the clock in the sidebar to cancel. Reloading the window clears the request.

## Keep desktop agents running after you quit

Only one server can use a CCode home at a time. Quit the desktop app, run `t3 service install` with the same CCode home, and reopen the app. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, sign in to CCloud, or run `t3 pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `t3 service uninstall`, then turn **Local environment** back on.

## Local network access

New services bind to localhost only, and other devices reach them through CCloud. To let devices connect directly over your LAN or Tailscale, run `t3 up --lan` (sets `T3CODE_LAN=true` in `service.env`), or `t3 up --no-lan` to stop. A service installed before this setting existed keeps listening until you run `t3 up --no-lan`.

With it on, your signed-in desktop and mobile apps prefer the direct connection when they can reach the host, and use CCloud otherwise. Direct connections use plain HTTP, so leave it off on a network you don't trust. Anyone on that network can reach the port (gated by pairing). Hosted `app.t3.codes` always uses CCloud.

`T3CODE_HOST` overrides `T3CODE_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your CCode home directory (`~/.t3/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `t3 service restart` after editing (and `chmod 600 ~/.t3/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so CCode starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `t3` path in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`. That path stays the same across updates, so the grant carries over; a service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`t3code-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of CCloud does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
t3 service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `t3 service restart` for OOM-killer protection to take effect, or `t3 service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where CCode keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all.

For memory and CPU, the notice names what is using the most on the whole
machine: agents and terminals by thread, plus other apps and commands, and what
to do about the largest. You can force stop an agent there; its thread also shows
a warning icon in the thread list. Other apps have to be quit on the machine
itself. Windows hosts show the warning without the list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older CCode
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `t3 service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run CCode as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                         |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                              |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status t3code.service`, then run `t3 service install`.                                                    |
| `restart-pending`                      | Run `t3 service restart` to switch to the newly installed version.                                                                            |

For CCloud issues, see [CCloud troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

CCode automatically prunes old internal history while keeping conversations. To keep large databases small, turn on **Settings → Labs → Delete old tool calls** on each machine. Once its database passes 1 GiB, CCode then permanently deletes tool calls, their output and reasoning that nobody has needed for a while:

- **Subagents:** after 2 days without activity. The parent thread keeps the prompt and the answer.
- **Other threads:** after 30 days without activity, even if the thread is unfinished.
- **Compacted threads:** 2 days after a compaction, long tool input and output from before it goes. The calls stay with the start and end of a long input, and commands keep the last 2,000 characters of their output.

Messages, answers, plans, failed steps, checkpoints, rendered pages, side chats and anything a live fork still shows stay. Deleted steps also disappear from thread exports, and CCode makes no backup of them. Turning it off stops the deletion but does not bring anything back. The provider's own session files are separate and are not changed.

With or without it, very long tool input and output is shortened when it is saved.

CCode returns freed space to the disk in the background while you keep working. With 1 GiB or more to return, that takes minutes to a few hours. To get it back at once, use **Reclaim** in **Settings → Maintenance** on any client. CCode on that machine goes offline for a few minutes, and running agents stop. Databases from older versions never shrink on their own until you do this once.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
t3 doctor          # Interactive repair (auto-stops/restarts a background service)
t3 doctor --dry-run
t3 doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `t3 doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).

## Recover from a failed database migration

Before upgrading an existing database, the desktop app and headless server save a gzip backup in `userdata/statev2.sqlite.backups` under the CCode data directory. Startup logs the archive path. CCode keeps the five most recent backups. If a migration fails or is interrupted, restarting the same build verifies and restores the original backup before retrying the upgrade.

To roll back the database, quit the desktop app and stop any server using that data directory. Run the following command against the archive you want to restore, using `--base-dir` if you use a custom data directory.

```sh
t3 doctor --restore-backup /path/to/backup.sqlite.gz
```

Restore verifies the archive and replaces the database contents with the state saved before the upgrade. Changes made since that backup are lost. Start the version that created the backup's database to roll back the upgrade. Starting a newer version will try its migrations again.
