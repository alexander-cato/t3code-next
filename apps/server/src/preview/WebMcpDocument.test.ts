import * as NodeVM from "node:vm";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vite-plus/test";

import { captureWebMcpDocument, runWebMcp } from "./WebMcpDocument.ts";

const origin = "https://tools.example";

function pageFixture(frameProperty: "window" | "source" = "source") {
  const window = { location: { origin }, isSecureContext: true, document: {} };
  const executeTool = vi.fn(async (_tool: unknown, input: object) => ({ echoed: input }));
  const getTools = vi.fn(async () => [
    { name: "book", description: "Book an appointment", [frameProperty]: window, origin },
    { name: "iframe", [frameProperty]: {}, origin },
    { name: "cross-origin", [frameProperty]: window, origin: "https://another.example" },
    { name: "unknown-frame", origin },
  ]);
  window.document = { modelContext: { getTools, executeTool } };

  const context = NodeVM.createContext({ window, navigator: {}, AbortSignal });
  const compiled = (callback: (...args: never[]) => unknown) =>
    NodeVM.runInContext(`(${callback.toString()})`, context) as (...args: unknown[]) => unknown;
  const handle = (value: unknown) => ({
    evaluate: async (callback: (...args: never[]) => unknown, arg: unknown) =>
      compiled(callback)(value, arg),
    evaluateHandle: async (callback: (...args: never[]) => unknown, arg: unknown) =>
      handle(await compiled(callback)(value, arg)),
    dispose: async () => {},
  });
  const page = {
    evaluateHandle: async (callback: (...args: never[]) => unknown) =>
      handle(await compiled(callback)()),
  } as unknown as Page;
  return { page, window, getTools, executeTool };
}

describe("WebMCP document approval", () => {
  it.each(["window", "source"] as const)(
    "lists and executes only approved top-level tools when the API exposes tool.%s",
    async (frameProperty) => {
      const { page, executeTool } = pageFixture(frameProperty);
      const approval = await captureWebMcpDocument(page, origin);
      expect(approval).not.toBeNull();
      expect(await runWebMcp(approval!, () => true, 2_000_000_000)).toEqual({
        tools: [{ name: "book", description: "Book an appointment" }],
      });

      for (const tool of ["iframe", "cross-origin", "unknown-frame"]) {
        await expect(runWebMcp(approval!, () => true, 2_000_000_000, { tool })).rejects.toThrow(
          /no longer available/,
        );
      }
      expect(
        await runWebMcp(approval!, () => true, 2_000_000_000, {
          tool: "book",
          arguments: { day: "Monday" },
        }),
      ).toEqual({ result: { echoed: { day: "Monday" } } });
      expect(executeTool).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses a revocation during discovery and a same-origin document replacement", async () => {
    const { page, window, getTools, executeTool } = pageFixture();
    const approval = await captureWebMcpDocument(page, origin);
    let approved = true;
    getTools.mockImplementationOnce(async () => {
      approved = false;
      return [{ name: "book", source: window, origin }];
    });
    await expect(
      runWebMcp(approval!, () => approved, 2_000_000_000, { tool: "book" }),
    ).rejects.toThrow(/needs approval/);
    window.document = {};
    await expect(runWebMcp(approval!, () => true, 2_000_000_000, { tool: "book" })).rejects.toThrow(
      /needs approval/,
    );
    expect(executeTool).not.toHaveBeenCalled();
  });
});
