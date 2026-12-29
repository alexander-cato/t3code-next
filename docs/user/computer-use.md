# Computer use on your Mac

Share one or more Mac windows with a chat to let its agent work in them. You choose the windows, approve access and can stop it from any app with **Command-Shift-Escape**. Computer use is off by default and requires the macOS desktop app.

## Turn it on

1. Open **Settings → Computer use** and turn on **Allow computer use**.
2. Allow **Accessibility** (to click, type and use menus) and **Screen Recording** (to show the window). **Open System Settings** takes you to each one.

## Mention a window in a chat

In the desktop app, type **@** in the message box and the name of an app or window you have open, then pick it. If the app has several windows, pick the one you mean. The message then shows the app and window it names.

Mention as many windows as the task needs, from one app or several. When you send the message, CCode asks you once, naming every window it would share with the chat. If you don't approve, the message stays in the box, and you can send it without sharing instead. If one of the windows can't be shared, for example because you closed it, nothing is shared yet. A notice names that window and lets you share the rest and send. If computer use is off or needs a permission, the **@** menu shows the next step.

A mention only names a window. It gives access when you pick the window, send the message yourself from the desktop app on this Mac, and approve. A mention that was pasted, or sent from your phone, by an agent or by a scheduled task, shares nothing.

Picking an app shares its front window. Its other windows aren't shared, but the agent can use the app's menus. Mention another window in a later message to add it. The ones already shared stay shared, and CCode asks only about the new one. One chat has shared windows at a time, so sharing from another chat ends the first chat's access after you approve. CCode doesn't bring the window forward when you send.

While a window is shared, its chat shows it above the message box in every client, with **Stop**. If several are shared, choose **Windows** to see each one and stop only that one, or **Stop all**. In the desktop app, **View** shows a live picture of a window. A small window icon marks the chat in the chat list, so you can find it from anywhere.

The list of open windows stays on your Mac. The app and window title you pick become part of the message, and while it's shared, the chat shows the title from when you shared it, so anyone who can read the chat can see them.

## Start from Settings

1. Choose **Choose a window…** and pick the app window the agent may use.
2. CCode asks you to approve the session. Nothing is controlled until you do.
3. Choose **Share with agent** and pick a thread on this Mac. CCode asks you to approve it.

The agent gets a new picture after an action or short sequence. It can also wait for a named control or zoom in on part of the window. It sees only the windows you shared, even when another app covers them, and it can't click where another normal window is on top. It can't type, paste, press keys or use menus while a password field is focused, or while another app has secure keyboard entry on. It also can't paste your clipboard with Command-V or a **Paste** menu command, though it can click a paste button the app shows in the window.

Only that thread gets access. Child threads it starts don't, but subagents that run inside the thread itself do. Sharing with another thread moves access there after you approve again. Anyone who can send messages in the thread, such as you on your phone, can ask its agent to use the window while it is shared.

For an agent outside CCode, choose **Copy instructions for another agent** from the same menu and paste them into its chat. The copied instructions work for up to five minutes, even if you also share the window with a chat. Anyone running on this Mac with those instructions can control the window during that time.

The session shows a live view of the window.

## Working in the background

In native Mac apps, the agent can read controls, press buttons, check boxes, choose radio buttons, expand sections, adjust supported sliders and fill in text fields while you work in another app. CCode uses macOS Accessibility for these actions, so it doesn't send keystrokes or move your mouse. An app can still come forward on its own.

Filling in a field and submitting it are separate actions. Submitting can send a message or a form, like pressing Return. Some apps only notice the new text once it's submitted. **Activity** lists this as **Submitted field**. The agent can't fill in password fields. If a control changes, the agent must look again before using it.

## Using custom controls

For a mixer, a drawing canvas or another custom surface, choose **View → Bring to front** above the message box. You can also switch to the window yourself. If the agent asks to bring it forward, CCode asks you to approve that switch. Your keyboard input then goes to the shared window.

The agent can hover, click with the left, right or middle button, double-click, triple-click, hold a button, drag along a path or scroll. For example, ask it to drag a mixer’s crossfader halfway to the right. It can also type, paste supplied text, hold keys, use shortcuts and choose commands from the app's menu bar.

The live view briefly marks where the agent pointed. Your own mouse stays where you left it. The agent can also move or resize the shared window within its current display. If the window changes size, the agent needs a fresh picture before it can click.

For a short sequence, CCode checks the window before each action and stops at the first refusal. Earlier steps can still have taken effect.

Keep the window in front and the control uncovered for these actions. Browser windows, Electron apps and some complex interfaces also need the foreground. Restore minimized or hidden windows and return to their Space first. Other windows and separate dialogs aren't shared.

Sharing works with threads on the environment the desktop app runs itself. Threads on other machines aren't listed, and neither are threads on a [background service](./background-service.md) the app only connects to.

## Stop it

- **End access to one of several windows:** choose **Windows** in the chat, then **Stop** next to it. The others stay shared.
- **End the session:** choose **Stop** or **Stop all** in the chat or on the settings page, or press **Command-Shift-Escape** in any app.
- **Keep the session but end the thread's access:** choose **Share with agent → Stop sharing with this thread**. Copied instructions keep working until they expire or you end the session.

**Stop** in the chat also works from your phone, a browser or any other client that can send messages in the chat.

Stop interrupts work in progress. An action the app has already received can still finish.

A window shared with a chat has **no five-minute limit**. It stays shared even while the agent is idle. A session without a chat ends after five minutes. While your Mac is locked, the agent can't see or control the window.

Closing a window, or quitting its app, ends access to that window, even if you open it again. Other shared windows stay shared.

All access ends when any of these happen.

- CCode finds Accessibility or Screen Recording turned off, even if you turn it back on
- you archive, delete or finish the thread
- you quit CCode, or it or its environment restarts
- you open a guest link on the thread, which can't be combined with a shared window

Guests never see the screenshots or typed text from a window you shared with a chat, including ones from before you opened the link. They can still read what the agent writes about them.

These protections depend on recognizing the computer-use tools by name. A script that hides or builds the tool name, or output produced indirectly by such a script, can still be visible to guests and other threads.

Copied instructions don't have these protections. If you paste them into a CCode thread, its guests can read the commands the agent runs with them, and opening a guest link doesn't end that access. Choose **Stop** first.

## Activity

Every session and action is listed under **Activity**: when it happened, which app, what was done and whether it worked. Typed and pasted text isn't recorded.

Computer use works only on the Mac running the desktop app. Remote clients such as your phone or `app.t3.codes` can't start or approve a session, but they show a shared window in its chat and can stop it.
