# Import browser data

Import cookies from another browser into the desktop app's [preview browser](./browser.md) so you can reuse existing signed-in sessions.

## Import a profile

1. Close the source browser.
2. Open **Settings → Browser → Browser profiles → Add profile** and choose a browser under **Import from**.
3. Allow any OS keyring unlock prompt.

This is a one-time copy—later login changes stay separate, and some sites may still require signing in again.

## Import browsing history

In the desktop app, open **Settings → Browser → Import browser history → Choose browser**. Select a browser, its profile if prompted, and the destination project. Choose **Import history** to add up to 50 recent web addresses to that project's history.

The visits stay on this device and appear under **Recently used** when you open a new browser tab in that project. Imported addresses omit query parameters and fragments. To remove a visit, use its remove action in **Recently used**.

History import supports Chromium-based browsers, Firefox and Zen where their profiles are detected, and Safari's default profile on macOS. Safari can require Full Disk Access.

## Platform notes

- **macOS (Safari)**: Requires temporary **Full Disk Access** (grant in System Settings, quit/reopen T3 Code if macOS requires it, then reopen the import wizard). You can revoke Full Disk Access afterward.
- **Windows cookie import**: Supports Firefox, Zen, and Helium profiles using standard encryption. Other Chromium browsers use app-bound encryption.
- Partitioned cookies are skipped on all platforms. Administrators can disable cookie import via [managed policy](./managed-policy.md#other-capabilities).
