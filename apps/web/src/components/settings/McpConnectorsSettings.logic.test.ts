import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_MCP_CONNECTOR_DRAFT,
  mcpConnectorConfigFrom,
  mcpConnectorDraftFrom,
  mcpConnectorDraftProblem,
  mcpConnectorIdentityLocked,
  parseMcpToolNames,
  withMcpConnectorGrant,
  type McpConnectorDraft,
} from "./McpConnectorsSettings.logic";

const codex = "codex" as ProviderInstanceId;
const claude = "claude" as ProviderInstanceId;

const draft: McpConnectorDraft = {
  ...EMPTY_MCP_CONNECTOR_DRAFT,
  name: "linear",
  endpoint: "https://mcp.linear.app/mcp",
  authorizationUrl: "https://linear.app/oauth/authorize",
  tokenUrl: "https://api.linear.app/oauth/token",
  clientId: "client-1",
  redirectUri: "http://127.0.0.1:8765/callback",
  grants: { [codex]: "search_issues\ncreate_issue, search_issues", [claude]: "  " },
};

describe("parseMcpToolNames", () => {
  it("splits on lines and commas and drops blanks and repeats", () => {
    expect(parseMcpToolNames(" a,\nb\n\n a ")).toEqual(["a", "b"]);
  });
});

describe("mcpConnectorDraftProblem", () => {
  it("accepts a complete draft with a loopback redirect", () => {
    expect(mcpConnectorDraftProblem(draft)).toBeNull();
  });

  it("points at the first field the server would reject", () => {
    expect(mcpConnectorDraftProblem({ ...draft, name: "Linear" })).toBe("name");
    expect(mcpConnectorDraftProblem({ ...draft, name: "t3-code" })).toBe("name");
    expect(mcpConnectorDraftProblem({ ...draft, endpoint: "http://mcp.linear.app" })).toBe(
      "endpoint",
    );
    expect(mcpConnectorDraftProblem({ ...draft, redirectUri: "http://example.com/cb" })).toBe(
      "redirectUri",
    );
    expect(mcpConnectorDraftProblem({ ...draft, revocationUrl: "nope" })).toBe("revocationUrl");
  });
});

describe("mcpConnectorConfigFrom", () => {
  it("grants only accounts with tools listed and omits empty optional fields", () => {
    const config = mcpConnectorConfigFrom(draft, [codex, claude]);
    expect(config.grants).toEqual([
      { providerInstanceId: codex, tools: ["search_issues", "create_issue"] },
    ]);
    expect("scope" in config.oauth).toBe(false);
    expect("revocationUrl" in config.oauth).toBe(false);
  });

  it("round-trips through a draft", () => {
    const config = mcpConnectorConfigFrom({ ...draft, scope: "read write" }, [codex]);
    expect(mcpConnectorConfigFrom(mcpConnectorDraftFrom(config), [codex])).toEqual(config);
  });
});

describe("mcpConnectorIdentityLocked", () => {
  it("locks the server and OAuth fields while a sign-in is held", () => {
    expect(mcpConnectorIdentityLocked("connected")).toBe(true);
    expect(mcpConnectorIdentityLocked("expired")).toBe(true);
    expect(mcpConnectorIdentityLocked("disconnected")).toBe(false);
    expect(mcpConnectorIdentityLocked(null)).toBe(false);
  });
});

describe("withMcpConnectorGrant", () => {
  it("sets one account's tools and removes an account without touching the others", () => {
    const granted = withMcpConnectorGrant(draft, claude, "search");
    expect(granted.grants).toEqual({ ...draft.grants, [claude]: "search" });
    expect(withMcpConnectorGrant(granted, codex, null).grants).toEqual({ [claude]: "search" });
  });
});
