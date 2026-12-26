import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import { describe, expect, it } from "vite-plus/test";

import { webMcpDocument } from "./previewWebMcp.ts";

const page = { documentId: "doc-1", origin: "https://example.com", approved: false };

function snapshot(overrides: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot {
  return {
    threadId: "thread-1",
    tabId: "tab-1",
    navStatus: { _tag: "Success", url: "https://example.com/a", title: "A" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    webMcp: page,
    updatedAt: "2026-11-29T12:00:00.000Z",
    ...overrides,
  } as PreviewSessionSnapshot;
}

describe("webMcpDocument", () => {
  it("reads the streamed page tools state of a loaded server tab", () => {
    expect(webMcpDocument(snapshot())).toEqual(page);
  });

  it("offers nothing without a supported document, while loading, or in a desktop tab", () => {
    // A server that predates page tools, or a page without them, sends no `webMcp` at all.
    const { webMcp: _absent, ...withoutPageTools } = snapshot();
    expect(webMcpDocument(withoutPageTools)).toBeNull();
    expect(
      webMcpDocument(
        snapshot({ navStatus: { _tag: "Loading", url: "https://example.com/a", title: "A" } }),
      ),
    ).toBeNull();
    expect(webMcpDocument(snapshot({ runtime: "desktop" }))).toBeNull();
    expect(webMcpDocument(null)).toBeNull();
  });
});
