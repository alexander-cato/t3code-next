import {
  HostComputerUseAction,
  type HostComputerUseBridge,
} from "@t3tools/contracts/hostComputerUse";

// oxlint-disable effecttsgo/node-builtin-import -- The per-session Unix socket is not an environment HTTP listener.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeAction = Schema.decodeUnknownOption(Schema.fromJsonString(HostComputerUseAction));
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_OPERATIONS = 4;

interface AgentCaller {
  readonly authorization: string;
  /** Aborts when the agent hangs up, as when its turn is stopped mid-action. */
  readonly signal: AbortSignal;
}

export interface AgentSocketInput {
  readonly signal: AbortSignal;
  /** Other bearers the session accepts besides the socket's own, such as a thread's share. */
  readonly accepts: (authorization: string) => boolean;
  readonly act: (action: HostComputerUseAction, agent: AgentCaller) => Promise<void>;
  readonly preview: (agent: AgentCaller) => ReturnType<HostComputerUseBridge["preview"]>;
  /** Ends the thread's share. The server calls it when the thread can no longer hold one. */
  readonly revoke: () => Promise<void>;
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export interface AgentSocket {
  readonly path: string;
  readonly token: string;
}

export async function openAgentSocket({
  signal,
  accepts,
  act,
  preview,
  revoke,
}: AgentSocketInput): Promise<AgentSocket> {
  signal.throwIfAborted();
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-host-"));
  const path = NodePath.join(directory, "agent.sock");
  const token = NodeCrypto.randomBytes(32).toString("hex");

  let operations = 0;
  const server = NodeHttp.createServer(
    { requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 1000, maxHeaderSize: 4096 },
    (request, response) => {
      const send = (
        status: number,
        body?: string | Buffer,
        headers: Record<string, string | number> = {},
      ) => {
        response.writeHead(status, {
          "Content-Type": Buffer.isBuffer(body) ? "image/jpeg" : "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "close",
          ...headers,
        });
        response.end(body);
      };

      const hangup = new AbortController();
      response.once("close", () => hangup.abort());

      const handle = async () => {
        const authorization = request.headers.authorization ?? "";
        const agent = { authorization, signal: hangup.signal };
        if (signal.aborted || (authorization !== "Bearer " + token && !accepts(authorization))) {
          send(403, "Host computer use access is unavailable.");
          return;
        }
        if (request.method === "DELETE" && request.url === "/share" && accepts(authorization)) {
          await revoke();
          send(204);
          return;
        }
        const previews = request.method === "GET" && request.url === "/preview";
        const acts = request.method === "POST" && request.url === "/act";
        if (!previews && !acts) {
          send(404);
          return;
        }
        if (operations >= MAX_OPERATIONS) {
          send(429, "Too many host computer use operations at once. Wait for one to finish.");
          return;
        }
        operations += 1;
        // The caller hanging up aborts the operation, so the close event always ends its slot.
        response.once("close", () => {
          operations -= 1;
        });
        if (previews) {
          const frame = await preview(agent);
          signal.throwIfAborted();
          send(200, Buffer.from(frame.dataUrl.slice("data:image/jpeg;base64,".length), "base64"), {
            "X-Image-Width": frame.width,
            "X-Image-Height": frame.height,
          });
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const data = Buffer.from(chunk);
          size += data.length;
          if (size > MAX_REQUEST_BYTES) {
            send(413, "Host computer use action exceeds the request limit.");
            return;
          }
          chunks.push(data);
        }
        const decoded = decodeAction(Buffer.concat(chunks).toString("utf8"));
        if (Option.isNone(decoded)) {
          send(400, "Invalid host computer use action.");
          return;
        }
        signal.throwIfAborted();
        await act(decoded.value, agent);
        send(204);
      };

      void handle().catch((error: unknown) => {
        if (!response.headersSent) {
          send(409, error instanceof Error ? error.message : "Host computer use operation failed.");
        }
      });
    },
  );
  // Well above MAX_OPERATIONS: a dropped connection could be the one that ends a thread's share.
  server.maxConnections = 32;
  const close = () => {
    server.close();
    server.closeAllConnections();
    void NodeFSP.rm(directory, { force: true, recursive: true }).catch(() => undefined);
  };
  try {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
  } catch (error) {
    close();
    throw error;
  }

  return { path, token };
}

/** Shell instructions for an agent outside CCode. They carry the socket's bearer. */
export function agentInstructions({ path, token }: AgentSocket): string {
  const curl =
    "curl --silent --show-error --fail-with-body --unix-socket " +
    shellQuote(path) +
    " -H " +
    shellQuote("Authorization: Bearer " + token);
  return [
    "I approved this agent on this Mac to view and interact with one app window. Access ends when I stop the session or it expires. Use only this socket and treat the bearer value as private.",
    "",
    "Save a preview to a local file and inspect it before acting. I will bring the approved window to the foreground for input.",
    'frame="$(mktemp -d -t t3-host-frame)/window.jpg"',
    curl + ' http://localhost/preview --output "$frame"',
    'printf "%s\\n" "$frame"',
    "",
    "Example action. Use the preview to choose the action and coordinates:",
    curl + ' http://localhost/act --json \'{"kind":"click","x":0.5,"y":0.5}\'',
    "",
    'Other action shapes are {"kind":"type","text":"…"}, {"kind":"paste","text":"…"}, {"kind":"key","key":"return","modifiers":["command"]}, {"kind":"scroll","x":0.5,"y":0.5,"dx":0,"dy":-3}, and {"kind":"menu","path":["Menu","Item"]}.',
  ].join("\n");
}
