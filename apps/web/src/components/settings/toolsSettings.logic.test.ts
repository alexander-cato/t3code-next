import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  suggestMcpServerName,
  type AgentMcpServer,
  type ListedAgentMcpServerSource,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isAgentMcpServerInT3,
  mcpServerAddress,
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
  extra: Partial<ListedAgentMcpServerSource> = {},
): ListedAgentMcpServerSource => ({
  agent,
  driver: ProviderDriverKind.make(driver),
  file: `~/.${driver}.json`,
  ...extra,
});
const claude = source("Claude", "claudeAgent");
const codex = source("Codex", "codex");
const native = (
  name: string,
  sources: ReadonlyArray<ListedAgentMcpServerSource>,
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
    home: "/home/user",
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

  it("shows a failure on the reporting account's server, or apart when that is unknown", () => {
    const work = ProviderInstanceId.make("work");
    const rows = (mine: object, theirs: object) =>
      list({
        native: [
          native("docs", [{ ...claude, ...mine }]),
          native(
            "docs",
            [{ ...claude, file: "~/.claude-work/.claude.json", ...theirs }],
            "https://work.example/mcp",
          ),
        ],
        failures: [failure("docs", null, { instanceId: work })],
      }).flatMap((entry) =>
        entry.failures.length === 0
          ? []
          : [entry.transport?.type === "http" ? entry.transport.url : undefined],
      );
    expect(
      rows({ instances: [ProviderInstanceId.make("claudeAgent")] }, { instances: [work] }),
    ).toEqual(["https://work.example/mcp"]);
    expect(rows({}, {})).toEqual([undefined]);
  });

  it("doesn't take a project for another whose folder ends alike", () => {
    const entries = list({
      native: [native("docs", [{ ...claude, project: "~/shop" }])],
      projectRoot: () => "/home/user/work/shop",
      failures: [failure("docs", "shop", { projectDefined: true })],
    });
    expect(entries.map((entry) => [entry.native.length, entry.failures.length])).toEqual([
      [0, 1],
      [1, 0],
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

describe("mcpServerAddress", () => {
  it("hides secrets typed into an address or a command, and keeps references", () => {
    expect(
      mcpServerAddress({ type: "http", url: "https://me:pw@x.example/mcp?key=abc", headers: [] }),
    ).toBe("https://…@x.example/mcp…");
    const args = [
      "--api-key",
      "abc",
      "--token=abc",
      "--header",
      "Authorization: Bearer abc",
      "--secret",
      "${SECRET}",
      "API_KEY=abc",
      "--url=https://x.example/?t=abc",
      "--keyboard",
      "us",
      "--port",
      "80",
    ];
    expect(mcpServerAddress({ type: "stdio", command: "run", args, env: [] })).toBe(
      "run --api-key … --token=… --header Authorization: … --secret ${SECRET} API_KEY=… --url=https://x.example/… --keyboard us --port 80",
    );
  });

  it.each([
    [["--header=Authorization: Bearer abc"], "--header=Authorization: …"],
    [["--header=Authorization: Bearer ${TOKEN}"], "--header=Authorization: Bearer ${TOKEN}"],
    [["--env=API_KEY=abc"], "--env=API_KEY=…"],
    [["--authtoken", "abc", "--secretkey", "-abc"], "--authtoken … --secretkey …"],
    [["-c", "export API_KEY=abc; run"], "-c …"],
    [["-c", "run postgres://me:abc@db.example/app"], "-c …"],
    [["postgres://me:abc@db.example/app other"], "…"],
    [["--db=postgres://me:abc@db.example/app"], "--db=postgres://…@db.example/app"],
    [["-c", "run https://x.example/mcp"], "-c run https://x.example/mcp"],
    [["--auth", "abc", "--pat=abc", "--passphrase", "abc"], "--auth … --pat=… --passphrase …"],
    [
      ["--header=Cookie: session=abc", "--author", "me", "--path", "/srv"],
      "--header=Cookie: … --author me --path /srv",
    ],
    [["https://x.example/s/a1b2c3d4e5f6a7b8c9/mcp"], "https://x.example/s/…/mcp"],
    [["-c", "run https://x.example/s/a1b2c3d4e5f6a7b8c9/mcp"], "-c …"],
    [
      ["https://eu-west-1.mcp-servers.example/@acme/docs-v2/mcp"],
      "https://eu-west-1.mcp-servers.example/@acme/docs-v2/mcp",
    ],
    [["--pass", "abc", "-e", "DB_PASS=abc", "PGPASS=abc"], "--pass … -e DB_PASS=… PGPASS=…"],
    [["jdbc:sqlserver://db.example;user=sa;password=abc"], "jdbc:sqlserver://db.example…"],
    [["postgresql://me:abc#9@db.example/app"], "postgresql://…@db.example/app"],
    [["me:abc@tcp(db.example:3306)/app", "me:abc@db.example:5432/app"], "… …"],
    [["npm:docs@1.2.3"], "npm:docs@1.2.3"],
    [["Server=db;Password=abc"], "Server=db;Password=…"],
    [["-y", "@example/token-server"], "-y @example/token-server"],
  ])("hides the secret in %j", (args, shown) => {
    expect(mcpServerAddress({ type: "stdio", command: "run", args, env: [] })).toBe(`run ${shown}`);
  });
});
