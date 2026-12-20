import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countMcpServersNeedingAttention,
  isAgentMcpServerInT3,
  listMcpServerEntries,
  mcpEntryState,
  mcpSignInTargets,
  type McpServerFailure,
} from "./toolsSettings.logic";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (name: string): AgentMcpServer => ({
  name,
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });
});

const source = (
  agent: string,
  driver: string,
  extra: Partial<AgentMcpServerSource> = {},
): AgentMcpServerSource => ({
  agent,
  driver: ProviderDriverKind.make(driver),
  file: `~/.${driver}.json`,
  ...extra,
});
const claude = source("Claude", "claudeAgent");
const codex = source("Codex", "codex");
const native = (
  name: string,
  sources: ReadonlyArray<AgentMcpServerSource>,
  url = transport.url as string,
): AgentMcpServer => ({ ...agentServer(name), transport: { ...transport, url }, sources });
const failure = (
  name: string,
  project: string | null,
  extra: Partial<McpServerFailure> = {},
): McpServerFailure => ({
  name,
  instanceId: ProviderInstanceId.make("claudeAgent"),
  provider: "Claude",
  driver: ProviderDriverKind.make("claudeAgent"),
  canDisable: true,
  definedBy: "agent",
  projectId: project === null ? null : ProjectId.make(project),
  signIn: {
    threadId: ThreadId.make(`thread-${project}`),
    providerThreadId: ProviderThreadId.make(`provider-${project}`),
  },
  ...extra,
});
const list = (input: Partial<Parameters<typeof listMcpServerEntries>[0]>) =>
  listMcpServerEntries({
    settings: DEFAULT_SERVER_SETTINGS,
    configs: {},
    statuses: [],
    native: [],
    failures: [],
    scope: undefined,
    projectRoot: (id) => `/home/user/${id}`,
    ...input,
  });

describe("listMcpServerEntries", () => {
  it("joins copies of one server and reports each copy that is off", () => {
    const entries = list({
      configs: { "docs-3": { ...saved, enabled: false } },
      native: [native("docs", [claude]), native("docs", [{ ...codex, disabled: true }])],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.saved.map(({ name }) => name)).toEqual(["docs-3"]);
    expect(mcpEntryState(entries[0]!, DEFAULT_SERVER_SETTINGS)).toEqual({
      kind: "partly-on",
      agents: ["Claude"],
    });
  });

  it("keeps a same-named server at another address, and a project's own, apart", () => {
    const entries = list({
      native: [
        native("docs", [claude]),
        native("docs", [{ ...claude, project: "~/shop" }], "https://shop.example/mcp"),
      ],
      failures: [
        failure("docs", null),
        failure("docs", "shop", { projectDefined: true }),
        failure("docs", "blog", { projectDefined: true }),
      ],
    });
    expect(
      entries.map((entry) => [
        entry.transport?.type === "http" ? entry.transport.url : undefined,
        entry.failures.map(({ projectId }) => projectId),
        entry.sharesName,
      ]),
    ).toEqual([
      ["https://tracker.example/mcp", [null], true],
      ["https://shop.example/mcp", ["shop"], true],
      [undefined, ["blog"], true],
    ]);
  });

  it("offers every sign-in an older environment reports per project in one entry", () => {
    const failures = ["shop", "blog"].map((project) => failure("docs", project));
    const entries = list({ native: [native("docs", [claude])], failures });
    expect(entries).toHaveLength(1);
    expect(mcpSignInTargets(entries[0]!)).toHaveLength(2);
    expect(mcpEntryState(entries[0]!, DEFAULT_SERVER_SETTINGS)).toEqual({
      kind: "needs-sign-in",
      projects: 2,
    });
    expect(countMcpServersNeedingAttention(failures)).toBe(1);
  });

  it("shows a switched-off server as still on for agents CCode can't switch", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, disabledAgentMcpServers: ["docs", "plugin"] };
    const entries = list({
      settings,
      native: [native("docs", [claude, source("Grok Build", "cursor")])],
    });
    expect(entries.map((entry) => [entry.name, mcpEntryState(entry, settings)])).toEqual([
      ["docs", { kind: "partly-on", agents: ["Grok Build"] }],
      ["plugin", { kind: "off" }],
    ]);
  });
});
