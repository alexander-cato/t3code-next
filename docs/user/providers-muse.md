# Muse Code

Run [Muse Code](https://dev.meta.ai/docs/muse-code) on your T3 Code server. Muse Code is disabled by default.

## Set up Muse Code

1. Install Muse Code on the server machine.
2. Open **Settings → Providers**, select the environment, enable **Muse Code** (set **Binary path** if not on `PATH`), and refresh provider status.
3. Sign in from **Settings → Providers →** the instance **→ Account → Sign in** (web and desktop) or **Settings → Providers →** the provider **→ Sign in** on mobile. T3 Code runs `muse login` on the server, as the user running T3 Code, and shows its terminal in the app.

> Note: Provider status does not verify login—if you are signed out, turns fail until you sign in again.

- **API key**: T3 Code ignores inherited server `META_API_KEY`. To bill an instance via API key instead of `muse login`, add `META_API_KEY` in that instance's **Environment** settings (overrides the saved login).
- **Multiple instances**: Instances on the same host share one Muse login unless given their own `META_API_KEY`, which also hides **Sign in**. To sign out, use the CLI on the server machine; T3 Code has no sign-out for it.
- **Updates**: In-app updates work when T3 Code recognizes the Muse launcher; otherwise update Muse on the host manually.

## Models, permissions, and limitations

- **Models**: Reported by Muse on the host (refresh provider status after config changes). If a listed model fails with an access error, pick another or add an allowed ID under **Custom models**.
- **Permission modes**: **Supervised** asks before commands and edits; **Auto** uses Muse's own reviewer; **Full access** runs without approval prompts. **Auto-accept edits** is unavailable.
- **Skills**: Muse loads its own skills (`muse skills` on the host); they do not appear in the composer's `$` menu.
- **Forks & rewind**: Forking starts a new session with copied conversation context; conversation rewind is not supported.
- **T3 tools**: Muse can use T3 Code's MCP tools when reachable (turns continue without them if unavailable).
