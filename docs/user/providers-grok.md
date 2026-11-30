# Grok Build

Run xAI's [Grok Build CLI](https://x.ai/cli) in T3 Code using your xAI subscription or `XAI_API_KEY`.

## Set up Grok Build

1. Install the Grok Build CLI (`@xai-official/grok`) on the machine running your T3 Code server.
2. Open **Settings → Providers**, enable **Grok Build**, and refresh. Set **Binary path** if `grok` isn't on the server's `PATH`.
3. Authenticate:
   - Sign in from **Settings → Providers →** the instance **→ Account → Sign in** (web and desktop) or **Settings → Providers →** the provider **→ Sign in** on mobile. T3 Code runs `grok login --device-auth` on the server and shows the code and link in the app, **or**
   - Set `XAI_API_KEY` in the Grok instance's **Environment** settings. The instance then uses the key and hides **Sign in**.

- **Multiple accounts**: Instances share one Grok login unless each sets its own `GROK_HOME` environment variable, which isolates logins and usage. To sign out, use the CLI on the server machine; T3 Code has no sign-out for it.
- **Updates**: In-app updates follow your install method (standalone script, Homebrew, mise, or Nix—update Nix and pinned installs via their package manager).

## Capabilities and limits

- **Models & options**: Discovers models and reasoning effort levels from Grok Build. Add unlisted models under **Custom models**.
- **Permission modes**: Supports **Supervised**, **Auto** (Grok reviews routine actions and forwards remaining approvals to you), and **Full access**. **Auto-accept edits** is not supported (runs as Supervised). File approvals offer session-wide allow; command approvals are per-request.
- **Skills**: Grok skills appear in the composer's `$` menu.
- **Usage & limits**: Subscription limits under **Usage → Limits** require a Grok sign-in (not `XAI_API_KEY` or custom endpoints). Usage totals only include turns with saved completed-turn records.
- **Not supported**: Conversation rewind (**Edit from here**) and the Plan interaction mode toggle.

## Troubleshooting

- **Provider check timeouts**: Startup checks in large directories can take 9–14 seconds. If discovery times out, set `T3CODE_GROK_PROBE_TIMEOUT_MS=60000` in the server's environment and restart ([Provider check timeouts](./install.md#provider-check-timeouts)).
