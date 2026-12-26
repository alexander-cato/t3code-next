import * as Schema from "effect/Schema";
import type { JSHandle, Page } from "playwright-core";

import { ServerBrowserOperationError } from "./ServerBrowserPage.ts";
import { McpToolDescriptor } from "@t3tools/contracts/mcpConnectors";

const decodeToolList = Schema.decodeSync(Schema.fromJsonString(Schema.Array(McpToolDescriptor)));
const decodeToolResult = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

declare const window: {
  readonly document: Document;
  readonly isSecureContext: boolean;
  readonly location: { readonly origin: string };
};

interface PageTool {
  readonly name: string;
  readonly origin?: string;
  readonly source?: object | null;
  readonly window?: object;
  readonly description?: string;
  readonly inputSchema?: Schema.Json;
}

interface ModelContext {
  readonly getTools?: () => Promise<ReadonlyArray<PageTool>>;
  readonly executeTool?: (
    tool: PageTool,
    input: Schema.JsonObject,
    options: { signal: AbortSignal },
  ) => Promise<Schema.Json>;
}

export const webMcpOrigin = (url: string) => {
  const parsed = URL.parse(url);
  return parsed?.protocol === "https:" ||
    (parsed?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
    ? parsed.origin
    : null;
};

export interface WebMcpDocumentHandle {
  readonly document: JSHandle<Document>;
  readonly origin: string;
}

export const isCurrentWebMcpDocument = ({ document, origin }: WebMcpDocumentHandle) =>
  document
    .evaluate((doc, expectedOrigin) => {
      if (
        doc !== window.document ||
        !window.isSecureContext ||
        window.location.origin !== expectedOrigin
      )
        return false;
      const api =
        (doc as Document & { modelContext?: ModelContext }).modelContext ??
        (navigator as Navigator & { modelContext?: ModelContext }).modelContext;
      return typeof api?.getTools === "function" && typeof api.executeTool === "function";
    }, origin)
    .catch(() => false);

export async function captureWebMcpDocument(
  page: Page,
  origin: string,
): Promise<WebMcpDocumentHandle | null> {
  const document = await page.evaluateHandle(() => window.document);
  const handle = { document, origin };
  if (await isCurrentWebMcpDocument(handle)) return handle;
  void document.dispose().catch(() => {});
  return null;
}

const denied = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: "WebMCP needs approval for the current document in this tab.",
  });

type WebMcpInput = { readonly tool: string; readonly arguments?: Schema.JsonObject };

export async function runWebMcp(
  approval: WebMcpDocumentHandle,
  isApproved: () => boolean,
  deadlineMs: number,
  input?: WebMcpInput,
) {
  if (!isApproved()) throw denied();
  const invocation = await approval.document
    .evaluateHandle(
      async (doc, { origin, name }) => {
        if (doc !== window.document || window.location.origin !== origin) return { kind: "denied" };
        const api =
          (doc as Document & { modelContext?: ModelContext }).modelContext ??
          (navigator as Navigator & { modelContext?: ModelContext }).modelContext;
        if (!api?.getTools || !api.executeTool) return { kind: "unsupported" };

        // Chrome 160 renamed the registering frame from window to source.
        const tools = (await api.getTools()).filter(
          (tool) => tool.origin === origin && (tool.source ?? tool.window) === window,
        );
        if (name === undefined)
          return {
            kind: "list",
            result: tools.slice(0, 100).map(({ name, description, inputSchema }) => ({
              name,
              description: description?.slice(0, 4096),
              inputSchema: inputSchema ?? undefined,
            })),
          };
        const matches = tools.filter((tool) => tool.name === name);
        return matches.length === 1 ? { kind: "call", api, tool: matches[0] } : { kind: "missing" };
      },
      { origin: approval.origin, name: input?.tool },
    )
    .catch(() => {
      throw denied();
    });

  try {
    if (!isApproved()) throw denied();
    const remaining = Math.floor(deadlineMs - performance.now());
    if (remaining <= 0)
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "WebMCP discovery exceeded the browser request deadline.",
      });

    const result = await invocation
      .evaluate(
        async (prepared, args) => {
          if (window.location.origin !== args.origin) return { kind: "denied" };
          if (prepared.kind !== "call") {
            return prepared.kind === "list"
              ? { kind: "list", value: JSON.stringify(prepared.result).slice(0, 262_145) }
              : { kind: prepared.kind };
          }
          if (!prepared.tool || !prepared.api?.executeTool) return { kind: "missing" };
          const result = await prepared.api.executeTool(prepared.tool, args.input, {
            signal: AbortSignal.timeout(args.timeout),
          });
          return { kind: "call", value: JSON.stringify(result ?? null).slice(0, 262_145) };
        },
        { origin: approval.origin, input: input?.arguments ?? {}, timeout: remaining },
      )
      .catch(() => {
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationExecutionError",
          message: "The WebMCP tool did not return a result from the approved document.",
        });
      });

    if (!isApproved() || result.kind === "denied") throw denied();
    if (result.kind === "unsupported")
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "This browser does not expose WebMCP tools.",
      });
    if (result.value === undefined)
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "That WebMCP tool is no longer available in the approved document.",
      });
    if (result.value.length > 262_144)
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationResultTooLargeError",
        message: "The WebMCP response exceeds the browser result limit.",
      });
    return result.kind === "list"
      ? { tools: decodeToolList(result.value) }
      : { result: decodeToolResult(result.value) };
  } finally {
    void invocation.dispose().catch(() => {});
  }
}
