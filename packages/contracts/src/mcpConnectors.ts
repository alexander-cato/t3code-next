import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PreviewDocumentId, PreviewTabId } from "./preview.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const ConnectorUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
export const McpConnectorToolName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export const McpToolArguments = Schema.Record(Schema.String, Schema.Json);

export const McpConnectorConfig = Schema.Struct({
  name: McpServerName,
  endpoint: ConnectorUrl,
  oauth: Schema.Struct({
    authorizationUrl: ConnectorUrl,
    tokenUrl: ConnectorUrl,
    revocationUrl: Schema.optionalKey(ConnectorUrl),
    clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
    redirectUri: ConnectorUrl,
    scope: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  }),
  grants: Schema.Array(
    Schema.Struct({
      providerInstanceId: ProviderInstanceId,
      tools: Schema.Array(McpConnectorToolName).check(Schema.isMaxLength(100)),
    }),
  ).check(Schema.isMaxLength(100)),
});
export type McpConnectorConfig = typeof McpConnectorConfig.Type;

export const McpConnectorKey = Schema.Struct({ name: McpServerName });
export const McpConnectorStatus = Schema.Struct({
  config: McpConnectorConfig,
  status: Schema.Literals(["disconnected", "connected", "expired"]),
});
export type McpConnectorStatus = typeof McpConnectorStatus.Type;

export const McpConnectorSignInStart = Schema.Struct({
  authorizationUrl: ConnectorUrl,
  expiresAt: Schema.Number,
});

export const McpConnectorSignInComplete = Schema.Struct({
  ...McpConnectorKey.fields,
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(8192)),
});

export const McpConnectorRevokeResult = Schema.Struct({
  remoteRevoked: Schema.Boolean,
});

export const McpToolDescriptor = Schema.Struct({
  name: McpConnectorToolName,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  inputSchema: Schema.optionalKey(Schema.Json),
});

export class McpConnectorError extends Schema.TaggedError<McpConnectorError>()(
  "McpConnectorError",
  {
    code: Schema.Literals([
      "invalid_config",
      "not_found",
      "denied",
      "not_connected",
      "authorization_failed",
      "upstream_failed",
      "unsupported",
      "storage_failed",
    ]),
    message: TrimmedNonEmptyString,
  },
) {}

export const PreviewWebMcpAccessInput = Schema.Struct({
  threadId: ThreadId,
  tabId: PreviewTabId,
  action: Schema.Literals(["status", "grant", "revoke"]),
  origin: Schema.optionalKey(ConnectorUrl),
  documentId: Schema.optionalKey(PreviewDocumentId),
});
export type PreviewWebMcpAccessInput = typeof PreviewWebMcpAccessInput.Type;

export const PreviewWebMcpAccess = Schema.Struct({
  origin: Schema.NullOr(Schema.String),
  approved: Schema.Boolean,
  documentId: Schema.optionalKey(PreviewDocumentId),
});
