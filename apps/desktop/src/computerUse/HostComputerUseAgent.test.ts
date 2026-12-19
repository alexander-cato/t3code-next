// oxlint-disable effecttsgo/node-builtin-import -- Exercise the local socket protocol without launching Electron.
import * as NodeHttp from "node:http";
import { expect, it, vi } from "vite-plus/test";
import { openAgentSocket } from "./HostComputerUseAgent.ts";

it("serves agent requests only with the approved bearer and closes on revocation", async () => {
  const lifetime = new AbortController();
  const act = vi.fn(async () => undefined);
  const preview = vi.fn(async () => ({
    dataUrl: "data:image/jpeg;base64,AA==",
    width: 1,
    height: 1,
  }));
  const instructions = await openAgentSocket({ signal: lifetime.signal, act, preview });
  const socketPath = instructions.match(/--unix-socket '([^']+)'/)?.[1];
  const authorization = instructions
    .match(/-H '(Authorization: Bearer [a-f0-9]+)'/)?.[1]
    ?.slice(15);
  expect(socketPath).toBeDefined();
  expect(authorization).toMatch(/^Bearer [a-f0-9]{64}$/);

  const send = (path: "/preview" | "/act", bearer: string, input?: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = NodeHttp.request(
        {
          socketPath,
          path,
          method: input === undefined ? "GET" : "POST",
          headers: { authorization: bearer },
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
          response.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end(input);
    });
  try {
    const action = '{"kind":"click","x":0.24,"y":0.8}';
    expect(await send("/preview", "Bearer unapproved")).toBe(403);
    expect(await send("/act", "Bearer unapproved", action)).toBe(403);
    expect(preview).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();

    expect(await send("/act", authorization!, '{"kind":"click","x":-1,"y":1}')).toBe(400);
    expect(await send("/act", authorization!, action)).toBe(204);
    expect(act).toHaveBeenCalledExactlyOnceWith({ kind: "click", x: 0.24, y: 0.8 });
    expect(await send("/preview", authorization!)).toBe(200);
    expect(preview).toHaveBeenCalledOnce();
  } finally {
    lifetime.abort();
  }
  await expect(send("/preview", authorization!)).rejects.toThrow();
  expect(preview).toHaveBeenCalledOnce();
});
