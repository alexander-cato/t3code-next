# MCP connectors

An MCP connector adds an MCP server to an environment once, with one sign-in shared by every provider account you allow. Each account gets only the tools you list for it.

This is separate from the MCP servers each provider sets up in its own configuration (see [MCP servers and skills](./tools.md)). Those keep working.

## Add a connector

1. Open **Settings → MCP connectors** and choose **Add connector**.
2. Enter the server's address and its OAuth details: authorization address, token address, client ID and redirect address. Use a public OAuth client with PKCE, registered with that redirect address.
3. Under **Accounts and tools**, check each provider account that may use the connector and list the exact tool names it may call, one per line. An account with no tools listed has no access.

## Sign in

Choose **Sign in** on the connector. Approve access in your browser. The browser then opens a page that may not load. Copy that page's address, paste it into T3 Code and choose **Finish sign-in**. This works the same from the desktop app, the web app and a remote browser.

The sign-in stays on the environment. Agents use the connector's tools but never see its tokens.

## Disconnect or remove

- **Disconnect** signs the connector out and keeps its settings, so you can sign in again later. You need to disconnect before you can change the server address or OAuth details.
- **Remove** signs it out and deletes it.

Both end agent access right away. If the service didn't confirm that it revoked access, T3 Code tells you, and you should also revoke T3 Code in the service's own settings.
