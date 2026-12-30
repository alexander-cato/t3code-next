// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a local ACP executable.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

// While the stall flag exists the agent never answers `session/new`, so a turn stays at "Starting".
const ACP = `
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

const stallFlag = process.argv[2];
const sessionId = "session-" + process.pid;
let prompts = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const respond = (id, result) => send({ id, result });
const configOptions = [{
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "model-a",
  options: [{ value: "model-a", name: "Model A" }],
}];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, { protocolVersion: 1, agentInfo: { name: "stalling-agent", version: "1.0.0" }, agentCapabilities: {}, authMethods: [] });
  } else if (method === "session/new") {
    if (!existsSync(stallFlag)) respond(id, { sessionId, configOptions });
  } else if (method === "session/set_config_option") {
    respond(id, { configOptions });
  } else if (method === "session/prompt") {
    prompts += 1;
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Answered prompt " + prompts },
        },
      },
    });
    respond(id, { stopReason: "end_turn" });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "Send now on a stalled turn says when the message sends and how to unblock it",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const script = NodePath.join(project, "stalling-acp.mjs");
    const stallFlag = NodePath.join(project, "stall.flag");
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(originalSettings);
    await NodeFSP.writeFile(script, ACP);
    settings.providerInstances["stalling-agent"] = {
      driver: "acpRegistry",
      displayName: "Stalling Agent",
      enabled: true,
      config: { source: "local", commandPath: process.execPath, commandArgs: [script, stallFlag] },
    };
    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      // The agent must list its model before it starts to stall.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) =>
              (event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : []
              ).some(
                (provider) =>
                  provider.instanceId === "stalling-agent" &&
                  provider.models.some((model) => model.slug === "model-a"),
              ),
            ),
            Stream.runHead,
          );
        }).pipe(Effect.scoped),
      );
      await NodeFSP.writeFile(stallFlag, "");
      const { cli } = makeState(T3_HOME);
      const started = await runPromise(
        cli([
          "thread",
          "start",
          project,
          "First request",
          "--title",
          "Stalled turn",
          "--provider",
          "stalling-agent",
          "--model",
          "model-a",
          "--json",
        ]),
      );
      const { threadId } = JSON.parse(started.stdout) as { threadId: string };
      await runPromise(cli(["thread", "send", threadId, "Second request"]));

      await t3.open({ threadId });
      const sendNow = screen.getByRole("button", "Send now", { exact: false });
      const notice = screen.getByText(/^Sends when this turn starts\./);
      await sendNow.tap();
      try {
        await expect(notice).toBeVisible({ timeout: 15_000 });
        await expect(sendNow).toBeHidden();
      } finally {
        await app.screenshot("send-now-on-a-stalled-turn");
      }

      await NodeFSP.rm(stallFlag);
      await screen.getByRole("button", "Stop generation").tap();
      await sendNow.tap();
      await expect(screen.getByText("Answered prompt 1")).toBeVisible({ timeout: 60_000 });
      await expect(sendNow).toBeHidden();
      await expect(screen.getByText("Answered prompt 2")).toBeHidden();
      await app.screenshot("sent-after-stop");
    } finally {
      await NodeFSP.writeFile(settingsPath, originalSettings);
    }
  },
);
