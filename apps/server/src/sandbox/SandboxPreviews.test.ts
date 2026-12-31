// oxlint-disable effecttsgo/node-builtin-import -- Stands in for CCloud's preview with the server that shows raw headers.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { SandboxJobId } from "@t3tools/contracts/sandboxJobs";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as SandboxPreviews from "./SandboxPreviews.ts";

it.live("a preview gets no cookie or sign-in of the browser, and sets none", () =>
  Effect.gen(function* () {
    const seen: NodeHttp.IncomingHttpHeaders[] = [];
    const port = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const server = NodeHttp.createServer((request, response) => {
          seen.push(request.headers);
          response
            .writeHead(200, {
              "set-cookie": "t3_session=stolen; Path=/",
              "clear-site-data": '"cookies"',
            })
            .end("page");
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
    ).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));

    const { url } = yield* (yield* SandboxPreviews.SandboxPreviews).open(
      SandboxJobId.make("sandbox-1"),
      {
        url: `http://127.0.0.1:${port}/v1`,
        project: "app",
        token: Redacted.make("project-token"),
        ca: null,
      },
      Effect.succeed({ origin: `http://p-1.localhost:${port}`, cookie: "preview=signed-in" }),
    );
    const headers = yield* Effect.callback<NodeHttp.IncomingHttpHeaders>((resume) => {
      NodeHttp.get(
        url.replace("localhost", "127.0.0.1"),
        { headers: { cookie: "t3_session=mine", authorization: "Bearer mine" } },
        (response) => {
          response.resume();
          resume(Effect.succeed(response.headers));
        },
      );
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ cookie: "preview=signed-in" });
    expect(seen[0]).not.toHaveProperty("authorization");
    expect(headers).not.toHaveProperty("set-cookie");
    expect(headers).not.toHaveProperty("clear-site-data");
  }).pipe(Effect.provide(SandboxPreviews.layer), Effect.scoped),
);
