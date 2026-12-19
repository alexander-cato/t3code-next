// oxlint-disable effecttsgo/node-builtin-import -- The per-session Unix socket is not an environment HTTP listener.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { HostComputerUseAction, type HostComputerUseBridge } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeAction = Schema.decodeUnknownOption(Schema.fromJsonString(HostComputerUseAction));
const MAX_REQUEST_BYTES = 32 * 1024;

interface Input {
  readonly signal: AbortSignal;
  readonly act: (action: HostComputerUseAction) => Promise<void>;
  readonly preview: () => ReturnType<HostComputerUseBridge["preview"]>;
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export async function openAgentSocket({ signal, act, preview }: Input): Promise<string> {
  signal.throwIfAborted();
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-host-"));
  const path = NodePath.join(directory, "agent.sock");
  const token = NodeCrypto.randomBytes(32).toString("hex");

  const server = NodeHttp.createServer(
    { requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 1000, maxHeaderSize: 4096 },
    (request, response) => {
      const send = (status: number, body?: string | Buffer) => {
        response.writeHead(status, {
          "Content-Type": Buffer.isBuffer(body) ? "image/jpeg" : "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "close",
        });
        response.end(body);
      };

      const handle = async () => {
        if (signal.aborted || request.headers.authorization !== "Bearer " + token) {
          send(403, "Host computer use access is unavailable.");
          return;
        }
        if (request.method === "GET" && request.url === "/preview") {
          const frame = await preview();
          signal.throwIfAborted();
          send(200, Buffer.from(frame.dataUrl.slice("data:image/jpeg;base64,".length), "base64"));
          return;
        }
        if (request.method === "POST" && request.url === "/act") {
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
          await act(decoded.value);
          send(204);
          return;
        }
        send(404);
      };

      void handle().catch((error: unknown) => {
        if (!response.headersSent) {
          send(409, error instanceof Error ? error.message : "Host computer use operation failed.");
        }
      });
    },
  );
  server.maxConnections = 4;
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
    'Other action shapes are {"kind":"type","text":"…"}, {"kind":"paste","text":"…"}, and {"kind":"menu","path":["Menu","Item"]}.',
  ].join("\n");
}
