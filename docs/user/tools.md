# MCP servers and skills

CCode can add MCP servers to the agent sessions on an environment and hide skills from its
agents. Add, edit and remove servers in **Settings → MCP servers**, or ask an agent to add one: it asks you
for any key in a private card. Either way, a value marked **Secret** goes to CCode's secret store,
never into settings.json. You can also edit the environment's `<t3-home>/userdata/settings.json`
(`~/.t3/userdata/settings.json` by default) yourself. CCode reads the file as soon as it's saved.
Agent sessions get the change when they next start.

The page also lists the servers Claude, Codex, Grok Build, Kiro, Antigravity and fx load from their
own configs. A server that several agents have at the same address is one row, with each copy inside
it. Two servers that share a name but not an address stay separate. Choose a project to see the
servers its own configs add.

When a server needs a sign-in, its row says so and names the agent if there is more than one. A
server Claude loads in every project needs one sign-in per Claude account, not one per project. A
Claude chat that is already open picks it up after its next reply.

Open a row to change one copy. **Turn off** keeps a server out of CCode's sessions, and its row then
offers **Turn on**. For a server from an agent's own config, it is in that copy's menu. It works for
Claude and Codex, goes by name, and leaves the agent's config as it is. **Add to CCode**, in a copy's menu, gives the server to
every agent. CCode preserves environment variable references and asks you to re-enter values written
in the agent's config.

### Move a server to the gateway

Open a row and choose **Use gateway…** in the menu of the copy you want to move. The preview shows
where CCode will save it, whether the name is already in use, and which credentials you need to
enter. Apply the preview after enabling **MCP gateway** in **Settings → Labs**. The gateway can relay
Streamable HTTP over HTTPS or loopback HTTP. Providers continue to start local command servers
directly.

If you already added the agent's server to CCode, check the destination in the preview. CCode
reuses a matching server in the same scope and keeps its sign-in and enabled state. If several
copies match or CCode can't compare private header values, choose **Use gateway…** on the
specific CCode copy instead.

Use the CCode server's row to sign in if it offers OAuth. CCode keeps its own sign-in and uses
the secret store for header values you re-enter. Your provider's native entry and sign-in stay
under the provider's control. If the original entry is enabled, the provider can still load it.
Restart an open agent session to pick up the gateway configuration.

If the file isn't valid JSON or holds a value CCode can't read, CCode runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Never put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

CCode fills in variables when an agent session starts, from the environment CCode runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. CCode reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

Most servers that sign in with OAuth need nothing more: the first agent session that uses one shows
a notice with a **Sign in** button. Some, such as Google's, only accept a client you registered with
them yourself. In Settings → MCP servers, edit the server and fill in **OAuth client**, or give that
client's ID and secret under `oauth` in the file, the secret as a `${NAME}` variable or saved by an
agent like any other key:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

With **Settings → Labs → MCP gateway** on, CCode signs in to such servers itself, and every agent
that gets your servers reaches them through CCode, which keeps the sign-in out of the agent's
config. Turning the gateway off pauses servers configured to require it. For other servers, Claude and
Codex use `oauth` and other agents connect directly.

Set `"enabled": false` on a server to switch it off without removing it. The names `t3-code` and
`t3-code-direct` are taken by CCode's own servers.

These servers come on top of the ones each agent loads from its own config, which CCode never
edits. Claude, Codex, Grok Build, OpenCode and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
routed through the MCP gateway. OpenCode 1.x gets them when CCode starts the OpenCode server. Muse Code and Pi aren't
supported yet.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex and OpenCode apply it; other agents have no way to hide one skill, so they
can still use it.

## Per project

Use the project picker in **Settings → MCP servers** to add, edit or migrate servers for one project,
or to sign in to, sign out of or remove the ones it adds. You can also ask an agent to switch an inherited
server on or off there. In the file, `projectSettingsOverrides`, keyed by project id, changes these for
one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
