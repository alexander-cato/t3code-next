import { McpServerName } from "@t3tools/contracts/agentTools";
import type { McpConnectorConfig, McpConnectorStatus } from "@t3tools/contracts/mcpConnectors";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export interface McpConnectorDraft {
  readonly name: string;
  readonly endpoint: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly revocationUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
  /** Tool names typed per account, one per line or separated by commas. */
  readonly grants: Readonly<Record<string, string>>;
}

export const EMPTY_MCP_CONNECTOR_DRAFT: McpConnectorDraft = {
  name: "",
  endpoint: "",
  authorizationUrl: "",
  tokenUrl: "",
  revocationUrl: "",
  clientId: "",
  redirectUri: "",
  scope: "",
  grants: {},
};

export function mcpConnectorDraftFrom(config: McpConnectorConfig): McpConnectorDraft {
  return {
    name: config.name,
    endpoint: config.endpoint,
    authorizationUrl: config.oauth.authorizationUrl,
    tokenUrl: config.oauth.tokenUrl,
    revocationUrl: config.oauth.revocationUrl ?? "",
    clientId: config.oauth.clientId,
    redirectUri: config.oauth.redirectUri,
    scope: config.oauth.scope ?? "",
    grants: Object.fromEntries(
      config.grants.map((grant) => [grant.providerInstanceId, grant.tools.join("\n")]),
    ),
  };
}

/** The draft with one account's tool list set, or removed when `tools` is null. */
export function withMcpConnectorGrant(
  draft: McpConnectorDraft,
  instanceId: string,
  tools: string | null,
): McpConnectorDraft {
  const grants = Object.fromEntries(
    Object.entries(draft.grants).filter(([id]) => id !== instanceId),
  );
  return { ...draft, grants: tools === null ? grants : { ...grants, [instanceId]: tools } };
}

export function parseMcpToolNames(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      text
        .split(/[\n,]/)
        .map((tool) => tool.trim())
        .filter(Boolean),
    ),
  ];
}

function isHttpUrl(value: string, { loopbackHttp }: { loopbackHttp: boolean }): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return (
      loopbackHttp &&
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export type McpConnectorDraftProblem =
  | "name"
  | "endpoint"
  | "authorizationUrl"
  | "tokenUrl"
  | "revocationUrl"
  | "clientId"
  | "redirectUri";

const isMcpServerName = Schema.is(McpServerName);

/** The first field the server would reject, checked here so the form can point at it. */
export function mcpConnectorDraftProblem(
  draft: McpConnectorDraft,
): McpConnectorDraftProblem | null {
  if (!isMcpServerName(draft.name.trim())) return "name";
  if (!isHttpUrl(draft.endpoint.trim(), { loopbackHttp: false })) return "endpoint";
  if (!isHttpUrl(draft.authorizationUrl.trim(), { loopbackHttp: false })) return "authorizationUrl";
  if (!isHttpUrl(draft.tokenUrl.trim(), { loopbackHttp: false })) return "tokenUrl";
  if (draft.revocationUrl.trim() && !isHttpUrl(draft.revocationUrl.trim(), { loopbackHttp: false }))
    return "revocationUrl";
  if (!draft.clientId.trim()) return "clientId";
  if (!isHttpUrl(draft.redirectUri.trim(), { loopbackHttp: true })) return "redirectUri";
  return null;
}

export function mcpConnectorDraftProblemMessage(
  problem: McpConnectorDraftProblem,
  resolve: MessageResolver = mSource,
): string {
  switch (problem) {
    case "name":
      return resolve(
        msg(
          "Start the name with a lowercase letter, then use up to 48 lowercase letters, numbers, - or _.",
        ),
      );
    case "endpoint":
      return resolve(msg("The server address needs to start with https://."));
    case "authorizationUrl":
    case "tokenUrl":
    case "revocationUrl":
      return resolve(msg("OAuth addresses need to start with https://."));
    case "clientId":
      return resolve(msg("Enter the OAuth client ID."));
    case "redirectUri":
      return resolve(msg("The redirect address needs https://, or http:// on this computer."));
  }
}

export function mcpConnectorConfigFrom(
  draft: McpConnectorDraft,
  accounts: ReadonlyArray<ProviderInstanceId>,
): McpConnectorConfig {
  const revocationUrl = draft.revocationUrl.trim();
  const scope = draft.scope.trim();
  return {
    name: draft.name.trim(),
    endpoint: draft.endpoint.trim(),
    oauth: {
      authorizationUrl: draft.authorizationUrl.trim(),
      tokenUrl: draft.tokenUrl.trim(),
      clientId: draft.clientId.trim(),
      redirectUri: draft.redirectUri.trim(),
      ...(revocationUrl ? { revocationUrl } : {}),
      ...(scope ? { scope } : {}),
    },
    // An account with no tools listed has no access, so it is left out.
    grants: accounts.flatMap((providerInstanceId) => {
      const tools = parseMcpToolNames(draft.grants[providerInstanceId] ?? "");
      return tools.length === 0 ? [] : [{ providerInstanceId, tools: [...tools] }];
    }),
  } as McpConnectorConfig;
}

/** The server refuses endpoint and OAuth changes while a sign-in is held. */
export function mcpConnectorIdentityLocked(status: McpConnectorStatus["status"] | null): boolean {
  return status === "connected" || status === "expired";
}

export function mcpConnectorStatusLabel(
  status: McpConnectorStatus["status"],
  resolve: MessageResolver = mSource,
): string {
  switch (status) {
    case "connected":
      return resolve(msg({ context: "MCP connector status" })`Connected`);
    case "expired":
      return resolve(msg({ context: "MCP connector status" })`Sign-in expired`);
    case "disconnected":
      return resolve(msg({ context: "MCP connector status" })`Not signed in`);
  }
}

export function mcpConnectorStatusVariant(
  status: McpConnectorStatus["status"],
): "success" | "warning" | "secondary" {
  switch (status) {
    case "connected":
      return "success";
    case "expired":
      return "warning";
    case "disconnected":
      return "secondary";
  }
}

export function mcpConnectorHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}
