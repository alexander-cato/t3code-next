# Devices

Use iOS Simulators, Android Emulators, physical phones and tablets, and [macOS virtual machines](#macos-virtual-machines) beside a thread. Agents can access them via `device_*` tools and the `agent-device` CLI.

## Open a device

Open the right panel in a project thread and choose **Device** (first-time setup starts the device hub, checks iOS/Android tools, and asks whether agents may control devices).

- Start a stopped device or attach to a running one; open additional devices via **+ → Device**.
- Click, drag, and type directly on the live screen; use the toolbar for Home, Back, Recents, rotate, power off, **3D view** (and fold/unfold on foldables), **Tools**, or **Float device over chat**.
- **Tools drawer**: Inspect the foreground app, toggle dark mode, text size, accessibility overlays, mock location, app permissions, iOS VoiceOver / test push notifications, and Android orientation / network toggles.
- Closing a tab stops streaming without powering off the device. Turn off **Settings → Devices → Simulators and emulators** to stop helper processes.

## Manage iOS simulators

With environment maintenance access, choose **Create iOS simulator** in the Device panel on a local or SSH Mac. Pick an installed iOS runtime and a compatible iPhone or iPad. Leave the name blank to use the model name. Choose **Start** when you’re ready to use it.

Stop a simulator and open **…** beside its name to rename, erase, or delete it. Erasing resets the simulator and removes its apps and data. Deleting removes the simulator itself. Both actions require confirmation and also affect simulators created in Xcode.

## Host prerequisites

Devices run on the environment's server machine (or an SSH/Simlock device host):

- **iOS Simulators**: macOS with Xcode.
- **Physical iPhones and iPads**: a Mac device host with Xcode 27 or later. Pair the device with the Mac, enable Developer Mode, and connect it. It appears as **Physical** in the Device panel. Open it and select **Capture screenshot** to take a still image. Keep the device unlocked for capture. Use `agent-device` for supported app controls.
- **Android Emulators**: Android SDK Platform-Tools, Android Emulator, Command-line Tools (latest), an AVD created in Android Studio, and `ffmpeg` with `libx264` on `PATH` (or `SERVE_EMU_FFMPEG`). Set `ANDROID_HOME` for custom SDK paths.
- **Physical Android devices**: SDK Platform-Tools only (no `ffmpeg`). Enable **USB debugging** (and **USB debugging (Security settings)** on Xiaomi devices), or pair wirelessly via `adb pair <addr>:<pairing-port>` then `adb connect <addr>:<port>`.

Restart the environment server after installing SDK tools or changing `PATH` / `SERVE_EMU_FFMPEG`.

On macOS and Windows, CCode requests the host GPU for smoother Android emulator graphics. If the emulator fails to start or shows a black screen, set `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS="-gpu auto"` on the host to restore automatic selection. Restart the environment server (for SSH devices, turn device support off and on), then power off and restart any running emulator.

## Agents and devices

For an isolated iOS test, ask for a temporary simulator matching a local simulator in **Device**. CCode uses its device type and iOS version. The original stays untouched. Repeating the request reopens this thread’s test copy with its current data. If you need a clean first run, ask for a fresh copy. CCode stops if there’s already a matching copy in this thread.

Save results outside the simulator. Ask to **keep** the copy by its ID to cancel automatic cleanup. Otherwise, a targeted shutdown by the owning agent or finishing the thread can release it. CCode checks for released copies while device support is running and can delete an unchanged, stopped copy after 24 hours. Closing a tab or releasing a device lease alone doesn’t start cleanup. Opening or stopping a test simulator yourself puts it under your control and prevents automatic cleanup. Its thread can keep it for ordinary use. If that thread was deleted or moved to another project, an environment maintainer can stop the copy, open **…** beside it and choose **Keep**. This preserves its data and removes the assignment. You can then manage it like any other simulator.

An interrupted creation or removal can leave an assignment without a usable simulator row. If its thread was deleted or moved, an environment maintainer can open **Create iOS simulator**, select the installed runtime and choose **Keep** beside the temporary assignment. Check the full reservation ID before confirming. This clears only that assignment and leaves all simulator data in place.

Enable **Settings → Devices → Agents can use devices** so agents can drive devices through `agent-device` (restart existing agent sessions after enabling). First iOS tap builds a small test runner once per server (~2 minutes).

If macOS says **AgentDeviceRunnerUITests-Runner quit unexpectedly**, that test runner crashed. Once macOS saves the crash report, CCode stops agents from starting it again on that simulator and tells them why. A beta iOS simulator runtime older than your Xcode can cause this, so check **Xcode → Settings → Components** for an update. The report can take a minute to appear, so you may see another alert first. The simulator works again after its iOS runtime or CCode's device tool is updated. Changing Xcode alone does not clear the block. To allow another try without an update, move the `AgentDeviceRunnerUITests-Runner` files in `~/Library/Logs/DiagnosticReports` to the Trash. This protection covers simulators on the environment's own Mac, not on SSH hosts.

When an agent opens a device, it floats over chat by default (set **Settings → Browser → Open agent previews in** to **Right panel** to open it there instead). On mobile, tap the device button above the composer to watch and interact.

## macOS virtual machines

A macOS VM is a separate Mac for testing desktop apps while you keep using your
own. It appears in the Device panel beside simulators and emulators. The
environment server must run on an Apple silicon Mac with
[Lume](https://cua.ai/docs/lume/quickstart) and
[Cua](https://cua.ai/docs/cua-cli) 0.4 or later installed, including when you
connect from another computer or your phone.

Turn on **macOS virtual machines** during device setup, in **Settings →
Devices**, or with **Turn on** in the Device panel, then choose **Create VM**.
Setup does not need the device hub if you only want VMs.
VMs run macOS Tahoe with four CPUs and 8 GB of memory. Allow at least 60 GB free
for the first image download and guest disk; Apple allows two running macOS VMs
at a time. Host folders and your clipboard are not shared.

Choose **Open** or **Start** next to a VM to watch and control its desktop in a
device tab. Like a device, it can save a screenshot or **Float VM over chat**.
Switching tabs keeps a VM's desktop connected, so it shows at once when you
return. Closing the tab ends the thread's control and leaves the VM running.
**Suspend** releases its CPU and memory and closes its views in every thread;
opening it again resumes it. **Delete** removes the VM and its files. Turning
VMs off closes their views without deleting or stopping them. VMs you manage
with your own Cua commands are not listed.

When **Agents can use devices** is on, agents open VMs with `device_open`, which
floats the VM over the chat or opens a tab the same way as a device. They drive
the desktop with `vm_control` and run guest commands with `vm_exec`. A build or
test suite runs as a background job that the agent reads with `vm_job`, so it
has no time limit. `vm_upload` copies a file from the thread's workspace into
the guest and `vm_download` copies one back. Source editing and Git stay in your
workspace.

Opening a VM tells the agent which macOS it runs, its size, and whether Xcode is
installed. The Tahoe image has the Command Line Tools only, so install Xcode in
the guest before asking an agent to build an Xcode project or run XCTest there.
Suspending a VM from the Device panel ends every agent's session on it. The next
call from an agent that was using it explains why, and the agent has to open the
VM again. An agent cannot suspend a VM that another thread has open.

In the Device panel, **Create VM** offers a fresh install, a reusable template,
or a one-off clone. To add a template, first shut a VM down fully, then choose
**Mark as template** from its actions menu. A template points to the current VM,
so future copies include changes you make to that source. **Remove template
designation** keeps the source and takes it out of the picker. Choose **Clone
VM** on a shut-down VM to copy it once. Copies have independent disks and include
the source's apps, files, settings, and any credentials stored in the guest.

Fresh installs and existing VMs stay yours. New copies are temporary by default.
Turn on **Keep VM** when creating a copy if you plan to keep its files or use it
as a base. You can also choose **Keep VM** from the VM's actions menu later.

When a compatible copy is available in this thread, CCode offers **Reuse VM**
before making another. Reuse includes previous files, settings and any saved
desktop. Choose **Create clean copy** for first-run tests or work that must be
isolated from previous runs. A clean copy still includes everything on the base.

Save your results outside a temporary VM. When finished, choose **Release for
cleanup** from the open VM's actions menu. This suspends the VM and makes it
eligible for deletion after 24 hours. An unused copy can expire 24 hours after
creation. Closing a tab or choosing **Suspend** alone keeps your work. At most four
temporary copies can be pending per environment. To make room, reuse one or
review the copies in Devices. **Keep VM** removes a copy from the limit
without deleting any files.

VMs that CCode can no longer match to their files appear under **Needs
attention** in the Device panel. If a VM was deleted or renamed outside CCode,
choose **Remove record** to stop listing it. If the VM is still there, CCode
won't delete it automatically. Choose **Keep VM** to go on using it. Neither
action deletes files. If CCode can't confirm that the files are gone, **Remove
record** changes nothing and tells you why.

If CCode says **Lume refused Cua's request**, it can't start or create VMs. Newer
Lume versions need a sign-in token that older Cua Spaces versions don't send.
Update Cua Spaces on the Mac that runs the VMs, which may fix it, then try again.
Some copied or adopted VMs may still not start after the update. The message goes
away once Lume accepts Cua, without restarting CCode. This can take a few minutes.
If you have no VMs yet, it goes away when you create one.

The panel distinguishes VMs managed by this environment, VMs you adopted from
Lume, and VMs discovered in Lume. For discoveries, Lume can report the storage
location and allocated disk space, but generally cannot tell CCode what created
them. APFS clones can share disk blocks, so allocated space is an estimate of
image size and says little about what deletion will free.

**Open** on a discovered VM adopts and starts the original. Everything that
changes in the guest stays in that VM. **Remove from CCode** suspends an adopted VM
if it is running and returns it to the discovered list with its files intact.
**Delete from Lume** permanently removes a discovered VM. The VM must be fully
shut down and free of CCode sessions and template designations. This action
requires the standard Lume home as the only configured store. Check that
outside tools and workflows no longer need it before confirming the host and
VM name.

Use **Schedule cleanup** to designate an eligible discovered Lume VM temporary.
CCode waits at least seven days, then cleans up when the VM is fully shut down and idle. The
cleanup date appears on the VM. **Keep VM** cancels cleanup, and marking it as
a template also cancels cleanup. Discovered VMs require opt-in. Keep VMs managed
by other tools under those tools' own retention policies.

When an agent finishes with a temporary copy, it should check background jobs
with `vm_job`, save the results and call `device_close` with `virtualMachine`
set to the exact VM name and `shutdown: true`. Closing all devices preserves
these copies. A missing job result pauses cleanup. An agent can use
`vm_create` with `from` for a fully shut-down base and `mode: "keep"` for
a permanent copy. Lume copies
start stopped. To open them in CCode, the guest must run Cua's guest service and the
app running the environment server needs **System Settings → Privacy & Security
→ Local Network** permission on the host. See
[macOS 27 guests](../internals/macos-vms.md#macos-27-guests).

In the mobile app, the thread's **Devices** menu starts or opens CCode-managed and
adopted VMs. The viewer can reconnect, close the thread's view, or suspend the
VM. Creation, template and cleanup management, and adding Lume VMs are available
on web and desktop.

## Remote connections

Device video streams through the environment server (works over LAN, Tailscale, and CCloud). Live video requires HTTPS or `localhost`—plain HTTP remote origins fall back to still images on iOS and disable video on Android (except Expo Simulators).

## SSH device hosts

Use simulators/emulators on another macOS or Linux machine (e.g., a Mac build host from Linux/Windows):

1. Open **Settings → Devices → Add source → Machine over SSH** and enter an SSH alias or `user@host` (uses the environment server's SSH config/keys; no password prompts).
2. Run **Test connection** to verify SSH, Node.js 24+, npm, and SDK tools (Android on SSH hosts requires full SDK tools + `ffmpeg` for emulators).
3. First listing installs pinned device helpers on the SSH host.

> Note: Remote simulators cannot reach `localhost` dev servers (like Metro) on your main host without port forwarding or a reachable network address.

## Simlock hosts

Connect to a [Simlock](https://incubator.callstack.com/simlock/) device pool (requires Simlock 0.9.0 or later with `capabilities.stream.enabled` and `capabilities.input.enabled`):

1. Enable **Settings → Devices → Use devices**.
2. Choose **Add source → Simlock pool** with an agent token (`simlock --gateway token create --role agent`) and an HTTPS gateway URL, such as one from Tailscale Serve (give each CCode server its own token; treat it like worker shell access). Agents' `agent-device` commands refuse to send the token over plain HTTP to another machine.
3. Closing a device with **Return device to the pool** releases the lease; simulators and emulators are wiped. Toolbar tools/rotation/screenshots are unavailable in the UI (agents can still invoke them via `device_open`).

### Enrolled phones and tablets

The enrolled phones and tablets that are ready on a connected, undrained worker appear in the list next to its simulators and emulators, marked **Physical**, one entry per model and OS version. Worker setup is covered in Simlock's [Use a real phone](https://incubator.callstack.com/simlock/docs/using-devices/agent-device#use-a-real-phone).

- A phone is not wiped when its lease ends. Simlock removes apps that weren't on the phone when it was enrolled, except App Store and TestFlight apps on an iPhone; settings, files, accounts, keychain items, and the data of every other app stay for whoever leases it next.
- A leased phone has no stop button in the device list. Open it and choose **Return device to the pool**.
- An iPhone's screen needs iOS 27 or later and a worker on Xcode 27 or later, and it takes no clicks or typing from the panel. Agents can still drive it.

## Device tool updates

The CCode server manages device hub and `agent-device` versions automatically on itself and SSH hosts. Check versions in **Settings → Devices → Check versions**; update the remote CCode server to receive newer device tools.
