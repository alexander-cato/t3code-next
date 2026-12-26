import * as Schema from "effect/Schema";
import { McpConnectorError, McpToolDescriptor } from "@t3tools/contracts/mcpConnectors";

const PROTOCOL_VERSION = "2025-11-25";
const COMPATIBLE_VERSIONS = new Set([PROTOCOL_VERSION, "2025-06-18", "2025-03-26"]);
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_LIST_PAGES = 20;
const McpResponse = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Number,
  result: Schema.optionalKey(Schema.Json),
});
const ToolList = Schema.Struct({
  tools: Schema.Array(McpToolDescriptor),
  nextCursor: Schema.optionalKey(Schema.String),
});
const decodeMcpResponse = Schema.decodeUnknownSync(McpResponse);
const decodeToolList = Schema.decodeUnknownSync(ToolList);
const decodeInitializeResult = Schema.decodeUnknownSync(
  Schema.Struct({ protocolVersion: Schema.String }),
);

export const upstreamFailed = () =>
  new McpConnectorError({
    code: "upstream_failed",
    message: "The connector did not return a usable response.",
  });

export async function connectorFetch(url: string, init: RequestInit, signal: AbortSignal) {
  // oxlint-disable-next-line effecttsgo/global-fetch -- The MCP SSE reader cancels the native body as soon as its response arrives.
  return fetch(url, {
    ...init,
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    redirect: "error",
    credentials: "omit",
  });
}

export async function readConnectorJson(response: Response, requestId?: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw upstreamFailed();
  const isEventStream = response.headers.get("content-type")?.includes("text/event-stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (isEventStream) throw upstreamFailed();
        return JSON.parse(buffer + decoder.decode()) as unknown;
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw upstreamFailed();
      buffer += decoder.decode(value, { stream: true });
      if (!isEventStream) continue;
      for (
        let separator = /\r?\n\r?\n/.exec(buffer);
        separator;
        separator = /\r?\n\r?\n/.exec(buffer)
      ) {
        const data = buffer
          .slice(0, separator.index)
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        buffer = buffer.slice(separator.index + separator[0].length);
        if (!data) continue;
        const message: unknown = JSON.parse(data);
        if (
          typeof message === "object" &&
          message !== null &&
          "id" in message &&
          message.id === requestId
        ) {
          return message;
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function withConnectorSession<A>(
  endpoint: string,
  token: string,
  signal: AbortSignal,
  use: (session: ConnectorSession) => Promise<A>,
) {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  let nextId = 0;
  const post = async (method: string, params?: Schema.Json, notification = false) => {
    const id = ++nextId;
    const response = await connectorFetch(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id }), method, params }),
      },
      signal,
    );
    if (response.status === 401) {
      void response.body?.cancel().catch(() => {});
      throw new McpConnectorError({
        code: "not_connected",
        message: "The connector no longer accepts this sign-in.",
      });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw upstreamFailed();
    }
    if (notification) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    const message = decodeMcpResponse(await readConnectorJson(response, id));
    if (message.id !== id || message.result === undefined) throw upstreamFailed();
    return { result: message.result, sessionId: response.headers.get("mcp-session-id") };
  };

  const initialized = await post("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "CCode", version: "1" },
  });
  const { protocolVersion } = decodeInitializeResult(initialized?.result);
  if (!COMPATIBLE_VERSIONS.has(protocolVersion)) throw upstreamFailed();
  if (initialized?.sessionId) headers.set("mcp-session-id", initialized.sessionId);
  headers.set("mcp-protocol-version", protocolVersion);
  try {
    await post("notifications/initialized", undefined, true);
    return await use({
      list: async (allowed) => {
        let cursor: string | undefined;
        const tools = new Map<string, typeof McpToolDescriptor.Type>();
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const response = await post("tools/list", cursor === undefined ? {} : { cursor });
          const decoded = decodeToolList(response?.result);
          for (const tool of decoded.tools) {
            if (allowed.has(tool.name)) tools.set(tool.name, tool);
          }
          cursor = decoded.nextCursor;
          if (!cursor || tools.size === allowed.size) return [...tools.values()];
        }
        throw upstreamFailed();
      },
      call: async (name, args) => {
        const response = await post("tools/call", { name, arguments: args });
        if (response === undefined) throw upstreamFailed();
        return response.result;
      },
    });
  } finally {
    if (initialized?.sessionId) {
      void connectorFetch(endpoint, { method: "DELETE", headers }, signal)
        .then((response) => response.body?.cancel())
        .catch(() => {});
    }
  }
}

interface ConnectorSession {
  readonly list: (
    allowed: ReadonlySet<string>,
  ) => Promise<ReadonlyArray<typeof McpToolDescriptor.Type>>;
  readonly call: (name: string, args: Schema.JsonObject) => Promise<Schema.Json>;
}
