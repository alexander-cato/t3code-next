# Computer use on your Mac

Computer use lets an agent click, type, paste, press keys, scroll and choose menu commands in one app window on your Mac, while you watch. It needs the desktop app on macOS and is off by default.

## Turn it on

1. Open **Settings → Computer use** and turn on **Allow computer use**.
2. Allow **Accessibility** (to click, type and use menus) and **Screen Recording** (to show the window). **Open System Settings** takes you to each one.

## Start a session

1. Choose **Choose a window…** and pick the app window the agent may use.
2. macOS asks you to approve the session. Nothing is controlled until you do.
3. Choose **Share with agent** and pick a thread on this Mac. macOS asks you to approve it.

The thread's agent can then look at the window and click, type, paste, press keys, scroll and choose menu commands in it, and it sees the result after each step. It sees only that window, even when another app covers it, and it can't click where another app's normal window is on top. It can't type, paste, press keys or use menus while a password field is focused, or while another app has secure keyboard entry on. It also can't paste your clipboard with Command-V or a **Paste** menu command, though it can click a paste button the app shows in the window.

Only that thread gets access. Child threads it starts don't, but subagents that run inside the thread itself do. Sharing with another thread moves access there after you approve again. Anyone who can send messages in the thread, such as you on your phone, can ask its agent to use the window while it is shared.

For an agent outside CCode, choose **Copy instructions for another agent** from the same menu and paste them into its chat. They work only for this session.

The session shows a live view of the window. Bring the window to the front when you want the agent to act in it.

Sharing works with threads on the environment the desktop app runs itself. Threads on other machines aren't listed, and neither are threads on a [background service](./background-service.md) the app only connects to.

## Stop it

- **End the session:** choose **Stop** on the settings page, or press **Command-Shift-Escape** in any app.
- **Keep the session but end the thread's access:** choose **Share with agent → Stop sharing with this thread**. Copied instructions keep working until the session ends.

Either one takes effect at once, even halfway through typing. Access also ends when:

- the session's 5 minutes are up
- you close the window or quit its app, even if you open the window again
- you archive, delete or finish the thread
- CCode or its environment restarts
- you open a guest link on the thread, which can't be combined with a shared window

Guests never see the screenshots or typed text from a window you shared with **Share with agent**, including ones from before you opened the link. They can still read what the agent writes about them.

These protections depend on recognizing the computer-use tools by name. A script that hides or builds the tool name, or output produced indirectly by such a script, can still be visible to guests and other threads.

Copied instructions don't have these protections. If you paste them into a CCode thread, its guests can read the commands the agent runs with them, and opening a guest link doesn't end that access. Choose **Stop** first.

## Activity

Every session and action is listed under **Activity**: when it happened, which app, what was done and whether it worked. Typed and pasted text isn't recorded.

Computer use works only on the Mac running the desktop app. Remote clients such as your phone or `app.t3.codes` can't start or approve a session.
