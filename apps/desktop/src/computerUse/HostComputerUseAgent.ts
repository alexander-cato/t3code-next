import {
  HOST_COMPUTER_USE_WINDOW_HEADER,
  HostComputerUseAction,
  HostComputerUseRegion,
  type HostComputerUseActOutcome,
  type HostComputerUseActResult,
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
const decodeRegion = Schema.decodeUnknownOption(Schema.fromJsonString(HostComputerUseRegion));
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_OPERATIONS = 4;

export interface AgentCaller {
  readonly authorization: string;
  /** The window the request names. */
  readonly windowId?: string;
  /** Aborts when the agent hangs up, as when its turn is stopped mid-action. */
  readonly signal: AbortSignal;
}

export interface AgentSocketInput {
  readonly signal: AbortSignal;
  readonly access: (authorization: string) => "thread" | "instructions" | null;
  readonly act: (
    action: HostComputerUseAction,
    agent: AgentCaller,
  ) => Promise<HostComputerUseActOutcome>;
  /** The window's controls as text, or why none can be used in the background. */
  readonly look: (agent: AgentCaller) => Promise<string>;
  readonly preview: (
    agent: AgentCaller,
    region?: HostComputerUseRegion,
  ) => ReturnType<HostComputerUseBridge["preview"]>;
  /** Ends the thread's share, or only one window's part. The server calls it for Stop too. */
  readonly revoke: (windowId?: string) => Promise<void>;
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export interface AgentSocket {
  readonly path: string;
  readonly issueToken: () => string;
}

export async function openAgentSocket({
  signal,
  access,
  act,
  look,
  preview,
  revoke,
}: AgentSocketInput): Promise<AgentSocket> {
  signal.throwIfAborted();
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-host-"));
  const path = NodePath.join(directory, "agent.sock");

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
        const header = request.headers[HOST_COMPUTER_USE_WINDOW_HEADER];
        const windowId = Array.isArray(header) ? header.join() : header;
        const agent = {
          authorization,
          signal: hangup.signal,
          ...(windowId === undefined ? {} : { windowId }),
        };
        const audience = access(authorization);
        if (signal.aborted || !audience) {
          send(403, "Host computer use access is unavailable.");
          return;
        }
        if (request.method === "DELETE" && request.url === "/share" && audience === "thread") {
          await revoke(windowId);
          send(204);
          return;
        }
        const previews = request.method === "GET" && request.url === "/preview";
        const zooms = request.method === "POST" && request.url === "/preview";
        const looks = request.method === "GET" && request.url === "/controls";
        const acts = request.method === "POST" && request.url === "/act";
        if (!previews && !looks && !acts && !zooms) {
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
        const sendFrame = async (region?: HostComputerUseRegion) => {
          const frame = await (region ? preview(agent, region) : preview(agent));
          signal.throwIfAborted();
          send(200, Buffer.from(frame.dataUrl.slice("data:image/jpeg;base64,".length), "base64"), {
            "X-Image-Width": frame.width,
            "X-Image-Height": frame.height,
            ...(frame.windowSize
              ? {
                  "X-Window-Width": frame.windowSize[0],
                  "X-Window-Height": frame.windowSize[1],
                }
              : {}),
            ...(frame.inFront === undefined ? {} : { "X-Window-In-Front": String(frame.inFront) }),
          });
        };
        if (previews) return sendFrame();
        if (looks) {
          const controls = await look(agent);
          signal.throwIfAborted();
          send(200, controls);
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
        const body = Buffer.concat(chunks).toString("utf8");
        if (zooms) {
          const region = decodeRegion(body);
          if (Option.isNone(region)) return send(400, "Invalid zoom region.");
          return sendFrame(region.value);
        }
        const decoded = decodeAction(body);
        if (Option.isNone(decoded)) {
          send(400, "Invalid host computer use action.");
          return;
        }
        signal.throwIfAborted();
        const result: HostComputerUseActResult = { outcome: await act(decoded.value, agent) };
        send(200, JSON.stringify(result), { "Content-Type": "application/json" });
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

  return { path, issueToken: () => NodeCrypto.randomBytes(32).toString("hex") };
}

/** Shell instructions for an agent outside CCode. They carry the socket's bearer. */
export function agentInstructions(path: string, token: string): string {
  const curl =
    "curl --silent --show-error --fail-with-body --unix-socket " +
    shellQuote(path) +
    " -H " +
    shellQuote("Authorization: Bearer " + token);
  return [
    "I approved this agent on this Mac to view and interact with one app window. Access ends when I stop the session or it expires. Use only this socket and treat the bearer value as private.",
    "",
    "Save a preview to a local file and inspect it before acting. Press, set, submit and adjust work in the background. For other actions I can bring the window forward, or focus asks me first.",
    'frame="$(mktemp -d -t t3-host-frame)/window.jpg"',
    curl + ' http://localhost/preview --output "$frame"',
    'printf "%s\\n" "$frame"',
    "",
    "Example action. Use the preview to choose the action and coordinates:",
    curl + ' http://localhost/act --json \'{"kind":"click","x":0.5,"y":0.5}\'',
    "",
    "List the window's controls. The first word of a line is the control's id, and it works only until the next list or action:",
    curl + " http://localhost/controls",
    "",
    'Coordinates are fractions of the full window, including after a zoom. POST {"x":0.25,"y":0.25,"width":0.5,"height":0.5} to /preview for detail.',
    'X-Window-In-Front reports focus. To guard against a resize, include sourceSize: [X-Window-Width, X-Window-Height] from the preview in pointer actions. To move and resize the approved window in front, use {"kind":"frame","frame":{"x":0.1,"y":0.1,"width":0.8,"height":0.8}} in fractions of its current display’s usable area.',
    'Examples: {"kind":"adjust","element":"…","value":0.5}, {"kind":"focus"}, {"kind":"click","x":0.3,"y":0.4,"button":"left","count":2}, {"kind":"move","x":0.3,"y":0.4}, {"kind":"drag","x":0.1,"y":0.3,"points":[[0.4,0.3],[0.8,0.4]],"durationMs":500}. Clicks accept left, right or middle and count 1–3. Click, drag and key accept durationMs up to 3000. Pointer and key actions accept modifiers.',
    'Other action shapes are {"kind":"press","element":"…"}, {"kind":"set","element":"…","text":"…"} (only replaces a field\'s text), {"kind":"submit","element":"…"} (confirms a field like Return, which can send or submit it), {"kind":"type","text":"…"}, {"kind":"paste","text":"…"}, {"kind":"key","key":"return","modifiers":["command"]}, {"kind":"scroll","x":0.5,"y":0.5,"dx":0,"dy":-3}, and {"kind":"menu","path":["Menu","Item"]}.',
  ].join("\n");
}
