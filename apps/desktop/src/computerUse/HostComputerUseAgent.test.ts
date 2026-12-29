// oxlint-disable effecttsgo/node-builtin-import -- Exercise the local socket protocol without launching Electron.
import * as NodeHttp from "node:http";
import { expect, it, vi } from "vite-plus/test";
import { type AgentCaller, agentInstructions, openAgentSocket } from "./HostComputerUseAgent.ts";

it("serves agent requests only with the approved bearer and closes on revocation", async () => {
  const lifetime = new AbortController();
  const act = vi.fn(async () => "in-front" as const);
  const look = vi.fn(async (_agent: AgentCaller) => 'abcde-1 button "Save"');
  const preview = vi.fn(async () => ({
    dataUrl: "data:image/jpeg;base64,AA==",
    width: 1,
    height: 1,
  }));
  const revoke = vi.fn(async (_windowId?: string) => undefined);
  let token: string;
  const socket = await openAgentSocket({
    signal: lifetime.signal,
    access: (bearer) =>
      bearer === "Bearer thread" ? "thread" : bearer === "Bearer " + token ? "instructions" : null,
    act,
    look,
    preview,
    revoke,
  });
  token = socket.issueToken();
  const instructions = agentInstructions(socket.path, token);
  const socketPath = instructions.match(/--unix-socket '([^']+)'/)?.[1];
  const authorization = instructions
    .match(/-H '(Authorization: Bearer [a-f0-9]+)'/)?.[1]
    ?.slice(15);
  expect(socketPath).toBeDefined();
  expect(authorization).toMatch(/^Bearer [a-f0-9]{64}$/);

  const send = (
    path: "/preview" | "/controls" | "/act" | "/share",
    bearer: string,
    input?: string,
    method = input === undefined ? "GET" : "POST",
    windowId?: string,
  ) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = NodeHttp.request(
        {
          socketPath,
          path,
          method,
          headers: {
            authorization: bearer,
            ...(windowId === undefined ? {} : { "x-window-id": windowId }),
          },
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
    expect(await send("/controls", "Bearer unapproved")).toBe(403);
    expect(preview).not.toHaveBeenCalled();
    expect(look).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();

    expect(await send("/act", authorization!, '{"kind":"click","x":-1,"y":1}')).toBe(400);
    expect(await send("/act", authorization!, action)).toBe(200);
    expect(act).toHaveBeenCalledExactlyOnceWith(
      { kind: "click", x: 0.24, y: 0.8 },
      { authorization, signal: expect.any(AbortSignal) },
    );
    expect(await send("/preview", authorization!, '{"x":0.5,"y":0,"width":1,"height":1}')).toBe(
      400,
    );
    expect(await send("/preview", authorization!)).toBe(200);
    expect(await send("/preview", "Bearer thread")).toBe(200);
    expect(await send("/controls", "Bearer thread")).toBe(200);
    expect(look).toHaveBeenCalledOnce();
    expect(preview).toHaveBeenLastCalledWith({
      authorization: "Bearer thread",
      signal: expect.any(AbortSignal),
    });
    // Copied instructions belong to no thread, so they cannot end one's share.
    expect(await send("/share", authorization!, undefined, "DELETE")).toBe(404);
    expect(revoke).not.toHaveBeenCalled();
    token = socket.issueToken();
    expect(await send("/preview", authorization!)).toBe(403);
    expect(await send("/share", "Bearer thread", undefined, "DELETE")).toBe(204);
    expect(revoke).toHaveBeenLastCalledWith(undefined);
    expect(await send("/share", "Bearer thread", undefined, "DELETE", "w-1")).toBe(204);
    expect(revoke).toHaveBeenLastCalledWith("w-1");
    expect(await send("/controls", "Bearer thread", undefined, "GET", "w-2")).toBe(200);
    expect(look).toHaveBeenLastCalledWith(expect.objectContaining({ windowId: "w-2" }));
  } finally {
    lifetime.abort();
  }
  await expect(send("/preview", authorization!)).rejects.toThrow();
  expect(preview).toHaveBeenCalledTimes(2);
});

it("ends a thread's share while every operation slot is held", async () => {
  const lifetime = new AbortController();
  const share = new AbortController();
  const { path: socketPath } = await openAgentSocket({
    signal: lifetime.signal,
    access: () => (share.signal.aborted ? null : "thread"),
    act: (_action, { signal }) =>
      new Promise((_, reject) => {
        for (const ends of [signal, share.signal]) {
          ends.addEventListener("abort", () => reject(new Error("No longer shared.")));
        }
      }),
    look: async () => "",
    preview: async () => ({ dataUrl: "data:image/jpeg;base64,AA==", width: 1, height: 1 }),
    revoke: async () => share.abort(),
  });
  const send = (method: string, path: string, body?: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const request = NodeHttp.request(
        { socketPath, path, method, headers: { authorization: "Bearer thread" } },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        },
      );
      request.once("error", reject);
      request.end(body);
    });
  try {
    const held = Array.from({ length: 4 }, () =>
      send("POST", "/act", '{"kind":"type","text":"long"}'),
    );
    await vi.waitFor(async () => expect(await send("GET", "/preview")).toBe(429));
    expect(await send("DELETE", "/share")).toBe(204);
    expect(await Promise.all(held)).toEqual([409, 409, 409, 409]);
  } finally {
    lifetime.abort();
  }
});
