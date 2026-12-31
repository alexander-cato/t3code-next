# macOS virtual machines

## macOS VMs share the panel and the tools, not the hub

macOS VMs appear in the Device panel and answer to `device_list`, `device_open`,
`device_screenshot`, and `device_close`, but they stay out of `DeviceService` and
its hosts. A VM streams Cua's own web viewer through
[`VirtualMachineViewerProxy`](../../apps/server/src/vm/VirtualMachineViewerProxy.ts)
and is driven through Cua's guest MCP server, so nothing from the hub, the
stream protocols above, or agent-device applies. The device tools route a
`virtualMachine` target to
[`VirtualMachineService`](../../apps/server/src/vm/VirtualMachineService.ts), and
only guest input, guest commands, uploads, and VM creation and deletion keep
`vm_*` tools.

VMs need no device hub, so the panel lists them while the hub is off once VMs
are turned on. Agents still reach them only with **Agents can use devices**: the
`vm_*` tools check the same `device` capability as the device tools. A VM tab is
an ordinary device tab whose id is `device:@vm:<name>`; host ids cannot contain
`@`, so it never collides with a device's tab.

Guest commands go through `cua sandbox exec`, which holds one process open per
command and has no detached mode. A long build would pin a host process and a
tool call for its whole run, so `vm_exec` with `background` writes the command
to a file under `~/.t3-vm-jobs/<id>` in the guest, starts it there, and returns.
`vm_job` reads the pid, exit code, and log tail from that directory. The state
lives in the guest so it survives a server restart and a suspend, and the
server keeps no job table to lose.

Sessions are per thread and VM, but a suspend or delete ends all of them. The
service remembers why each session ended, so a thread that loses its VM to
another client learns why on its next call. `device_list` also reads Lume's own
store. Cua lists
only the VMs it created, while Apple's limit of two running macOS guests counts
every VM on the Mac, so the slot holders are visible only there. The same list
names them when a start fails at the limit.

The agent path supplies the caller's thread ID. Older clients without that
field continue to create retained VMs. A native Cua guest with saved memory
can still be forked as a retained copy. Temporary copies need a cold source.
Cua can list a suspended guest as stopped. For imported Lume images
and their descendants, check Lume for saved memory before copying. A fork
can resume a NAT guest behind a new Cua gateway with no route to its guest
service. Use a fully shut down base instead. The Device panel uses a cold Lume clone for both a one-off copy and a
new guest from a template. Copying cold avoids resuming another guest's saved
memory. The template designation stores a reference to the source disk and
does not reserve extra storage. CCode holds that source against concurrent CCode
starts, removal and adoption until cloning finishes.

Lume VM names and guest machine identifiers can be reused. Template references
and retention policy bind to the backing disk's path, inode and creation time.
The device number is not part of that identity because macOS can renumber the
volume on restart, which would make every saved record unverifiable. APFS does
not reuse inode numbers, so a VM deleted and recreated under the same name gets a
new identity. Clones inherit their source's creation time, so it cannot tell
them apart on its own. Records saved with a device number are rewritten while
that number still matches. A copy loses its release state and a discovered VM
loses its cleanup schedule, because Devices may have promised to keep a VM whose
number did not match until then. One that no longer matches stays unverified until
the user resolves it. CCode offers
template, clone and cleanup actions when it can verify the disk in the standard
`~/.lume` directory. Lume prints its storage paths without escaping, so CCode
requires the standard home to be the only configured store. It uses Lume's
Foundation path expansion to verify the store and passes that path to new Lume
clone and delete operations and re-reads inventory before applying an action.
Discovered VMs require per-disk opt-in and a cold shutdown. A new disposable
copy also needs a matching Cua registration, owner thread and disk. Cua removes
a registered guest by name. A missing registration must never turn that
schedule into permission to delete a discovery through Lume. Store the expiry
inside the owner record so an older server that ignores it sees no deadline.

Only the exact idle state observed at creation or release is eligible. An
ordinary suspension can hold unfinished work. A named owner release records
the stopped guest's file metadata after suspension. Opening invalidates that
snapshot before resume. Background job IDs are recorded before dispatch and
cleared only on a confirmed exit. A lost reply or job therefore blocks cleanup
even across restarts. Keep cancels the schedule. The idle grace period also
starts again on restart.

A VM deleted outside CCode leaves its policy and its Cua registration behind.
Clearing them must never run a delete command, because the name could belong to
another disk by then. A disk counts as gone only when the standard store is
verified, Lume's whole listing parses, neither it nor the store has that name,
and no remaining disk has the saved identity, which would mean a rename. Any
error means unknown and keeps the record. Cua's list is no evidence either way,
since it repeats registrations. Only the user can clear the record of a renamed
VM, or one saved with an outdated device number, which cannot rule out a rename.
Agents can see these records and cannot clear them. The user's removal repeats the
check and changes nothing when the answer is unknown. Clients must show only the
problems the server publishes, never infer one from a missing inventory entry,
because a failed listing leaves the inventory empty. A `~/.lume` whose volume is
not mounted looks like an empty store. That can clear records, never a VM.

Lume has no atomic compare-and-delete operation or
outside workflow ownership, so keep a copy before using it outside CCode.

### macOS 27 guests

Cua's images run macOS Tahoe. A macOS 27 VM starts from a Lume VM that Cua did
not create, such as a clone of Native Tile's CI image, prepared once by hand the
way Cua's image is:

1. SIP is off (recoveryOS, then `csrutil disable`), so an agent can grant an app
   it built Accessibility or Screen Recording by writing TCC.db.
2. Cua's guest service is installed as in Cua's image:
   `/Applications/Cua Spacesd.app`, `/opt/cua/bin/start-spacesd.sh`, and the
   `com.trycua.spacesd` LaunchAgent.
3. `com.trycua.cua-env-driver` has Accessibility, Screen Recording, and PostEvent
   in the system TCC.db, and Cua's `ScreenCaptureApprovals.plist` keeps macOS
   from asking about the private window picker. Its entry needs
   `kScreenCapturePrivacyHintPolicy` 3153600000 and a
   `kScreenCapturePrivacyHintDate` a century out, as macOS writes for its own
   screen-sharing agent; the 30-day default lapses, and the prompt then stalls
   Cua's guest service until someone answers it.
4. No token is baked in, and `~/.cua/spacesd` is empty, so each clone gets its
   own token and machine key.
5. Setup Assistant has been finished once, so a boot reaches the desktop.

To move a base to a newer macOS 27 release, upgrade a clone in place rather
than install a fresh restore image, which would undo all five steps. Software
Update in the guest offers only public releases, and `seedutil` no longer
enrolls a Mac in betas, so a beta comes from its full installer
(`InstallAssistant.pkg`) and `startosinstall`. Take the installer's URL from the
`DeveloperSeed` catalog named in the guest's
`Seeding.framework/Resources/SeedCatalogs.plist`; Apple pulls a beta's
installer once the next beta ships, so links copied from elsewhere go stale.
SIP, the guest service, and the TCC rows survive the upgrade, but the first boot
after it shows a short Setup Assistant that must be finished. Then delete the
installer, empty `~/.cua/spacesd` inside the guest as the last step before
shutting it down, and `lume clone` the result as the new base.

A copy of such a VM runs `lume clone` and then writes the
files that make the clone a Cua sandbox, the same files Cua writes for its own:

- `virtual-machines/cua/<name>.json` under the state directory, Cua's sandbox
  record, with a new 256-bit guest token. Like Cua's own records it is 0600 in
  a 0700 folder.
- `~/.cua/vmm/lume/<name>/setup/env-token`, the same token. Cua shares this
  folder with the guest at every start, and `start-spacesd.sh` reads it there.
- `~/.cua/vmm/lume/<name>/ports.json`, `[3211]`. It tells Cua the guest
  publishes its service; without it Cua runs commands over SSH and refuses
  `--cwd` and `--timeout`.

The record is written last. On a failed write, keep the unverified disk for
manual review instead of deleting a potentially unrelated guest by name.
These are Cua's private formats, checked against Cua 0.24.1, so a Cua update
that changes them breaks this path at `device_open` and nothing else.
`cua sandbox rm` deletes the clone, its folder, and its record.

Newer Lume versions answer a request without a sign-in token with a 401, and
older Cua versions send none. `cua sandbox ls` hides this: it exits 0 and repeats
each VM's last known status. So CCode runs `cua sandbox info` for one VM, and only a
401 counts as a refusal. It runs before a create, an adoption, or a start that would
discard a release, because Cua would fail only after CCode had changed something.
Ordinary listings skip it. They ask again only while a refusal is showing, to
notice when it ends. A successful check ends it, also for a missing VM, which Cua
reports as a success with status `missing`. So does Cua's own refusal of a VM it has
no ownership record for, because Lume answered first. A Lume 404 is only a fallback.
Any other failure proves nothing, so it keeps the refusal. With `lume serve` stopped,
Cua can read the status without it, so a check can succeed too early. The next start
or creation that Lume refuses brings the message back.

With no VM in Cua's list there is nothing to ask about beforehand. A copy of a
Lume VM needs no Cua command, so it would finish and look usable. CCode therefore
asks about the new VM itself, keeps it, and reports the creation as failed. A first
adoption registers the VM, and its start reports the refusal. CCode never reads
Lume's token or passes one on.

Cua's own VMs sit behind its network gateway, which forwards guest ports to
127.0.0.1. A clone made this way stays on Lume's NAT, and Cua reaches its guest
service at the guest's 192.168.64.x address. macOS lets an app reach that
address only with Local Network permission, so the app that runs the CCode server
needs it. Without it, `device_open` waits for the desktop and fails.

VM tabs stay mounted while hidden
([`VirtualMachineTabs`](../../apps/web/src/components/vm/VirtualMachineTabs.tsx)):
remounting reopens the VM and restarts Cua's stream, which takes seconds where a
device stream takes a frame. Moving an iframe in the DOM also reloads it, so the
tabs render in id order, not tab order. On web, CCode draws the VM's controls rail
and the bridge hides Cua's toolbar; fullscreen and file pickers inside the frame
need the frame's own user activation, so they cannot move to the rail.

Cua's viewer reports `streaming` as soon as its media session opens, before any
video. A long-running guest service can reach a state where sessions open but its
screen capture delivers no frames, and only restarting the service recovers it.
So the bridge reports `streaming` only after a frame is drawn. With no frame, it
asks the server to restart the guest service for its lease and reports `failed`,
and the client reconnects.
