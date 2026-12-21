import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Projects from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpServerMigration from "./McpServerMigration.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
            "X-Debug": "",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
      { name: "X-Debug", value: "", sensitive: false },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it("keeps case-insensitive duplicates in a Codex header table for migration review", () => {
  const [server] = parseCodexToml(`
[mcp_servers.docs]
url = "https://fixture.example/mcp"
http_headers = { X-Team = "\${TEAM}", x-team = "\${OTHER}" }
env_http_headers = { x-team = "FALLBACK", Extra = "EXTRA", extra = "SECOND" }
`);
  assert.equal(server?.transport?.type, "http");
  if (server?.transport?.type === "http") {
    assert.deepStrictEqual(
      server.transport.headers.map(({ name }) => name),
      ["X-Team", "x-team", "Extra", "extra"],
    );
  }
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list().pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {
        CURSOR_CONFIG_DIR: path.join(home, "cli"),
      }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
              instances: [ProviderInstanceId.make("claudeAgent")],
            },
            {
              agent: "Grok Build",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
              instances: [ProviderInstanceId.make("claudeAgent")],
            },
          ],
        },
        {
          name: "live",
          unsupported: "unsupported",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
              instances: [ProviderInstanceId.make("claudeAgent")],
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("previews a project migration, rejects scope and stale names, then applies once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const projectId = ProjectId.make("fixture-project");
    const workspaceRoot = path.join(home, "project");
    const file = path.join(workspaceRoot, ".mcp.json");
    const exactNativeAlias = `${"a".repeat(47)}-`;
    const longNativeName = `${exactNativeAlias}example`;
    const original = JSON.stringify({
      mcpServers: {
        docs: {
          type: "http",
          url: "https://docs.example/mcp",
          headers: { Authorization: "Bearer native-secret", "X-Team": "${TEAM}" },
          timeout: 30,
        },
        unsupported: { type: "sse", url: "https://docs.example/sse" },
        "global-docs-2": { type: "http", url: "https://workspace.example/mcp" },
        [exactNativeAlias]: { type: "http", url: "https://workspace.example/mcp" },
        duplicate: {
          type: "http",
          url: "https://workspace.example/mcp",
          headers: { "X-Team": "${TEAM}", "x-team": "${OTHER}" },
        },
      },
    });
    yield* fs.makeDirectory(workspaceRoot);
    yield* fs.writeFileString(file, original);
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "global-docs": { type: "http", url: "https://global.example/mcp" },
          [longNativeName]: { type: "http", url: "https://global.example/mcp" },
        },
      }),
    );
    const project = {
      id: projectId,
      workspaceRoot,
      title: "Fixture",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const direct = {
      enabled: true,
      transport: { type: "stdio", command: "docs", args: [], env: [] },
    } as const;
    yield* Effect.gen(function* () {
      const service = yield* McpServerMigration.McpServerMigration;
      const settings = yield* ServerSettings.ServerSettingsService;
      const [docs, unsupported] = (yield* service.discover(projectId)).servers;
      assert.equal(unsupported?.unsupported, "sse");
      const [global, long] = (yield* service.discover()).servers;
      assert.equal(global?.name, "global-docs");
      const source = { kind: "native", name: docs!.name, source: docs!.sources[0]! } as const;
      const wrongScope = yield* service.preview({ source }).pipe(Effect.flip);
      assert.include(wrongScope.message, "native scope");
      const input = { source, projectId };
      const fromAgent = {
        source: { kind: "native", name: global!.name, source: global!.sources[0]! },
      } as const;
      const globalReview = yield* service.preview(fromAgent);
      assert.equal(globalReview.name, "global-docs-3");
      const longNameReview = yield* service.preview({
        source: { kind: "native", name: long!.name, source: long!.sources[0]! },
      });
      assert.equal(longNameReview.name, `${"a".repeat(46)}-2`);
      const duplicate = (yield* service.discover(projectId)).servers.find(
        (server) => server.name === "duplicate",
      )!;
      const duplicateHeaders = yield* service
        .preview({
          projectId,
          source: { kind: "native", name: duplicate.name, source: duplicate.sources[0]! },
        })
        .pipe(Effect.flip);
      assert.include(duplicateHeaders.message, "duplicate HTTP header names");
      const initial = yield* service.preview(input);
      assert.equal(initial.name, "docs-2");
      assert.equal(initial.native?.source.file, "~/project/.mcp.json");
      assert.isFalse(initial.gatewayEnabled);
      const labsOff = yield* service
        .apply({ ...input, revision: initial.revision })
        .pipe(Effect.flip);
      assert.include(labsOff.message, "Labs");
      yield* settings.updateSettings({ mcpGatewayEnabled: true });
      const first = yield* service.preview(input);
      yield* settings.updateSettings({ mcpServers: { "docs-2": direct } });
      const stale = yield* service.apply({ ...input, revision: first.revision }).pipe(Effect.flip);
      assert.include(stale.message, "preview changed");
      const review = yield* service.preview(input);
      assert.equal(review.name, "docs-3");
      assert.equal(review.conflict, "docs");
      assert.equal(review.project, "Fixture");
      assert.deepStrictEqual(review.headers, [
        { name: "Authorization", action: "enter" },
        { name: "X-Team", action: "reference", reference: "${TEAM}" },
      ]);
      assert.deepStrictEqual(review.omitted, ["timeout"]);
      assert.notInclude(JSON.stringify(review), "native-secret");
      const change = {
        ...input,
        revision: review.revision,
        headers: { Authorization: "replacement" },
      };
      const applies = yield* Effect.all([service.apply(change), service.apply(change)], {
        concurrency: "unbounded",
      });
      assert.equal(applies.filter((result) => result.applied).length, 1);
      const saved = yield* settings.getSettings;
      assert.deepStrictEqual(saved.mcpServers, { "docs-2": direct });
      const imported = saved.projectSettingsOverrides[projectId]?.mcpServers?.["docs-3"]?.transport;
      assert.equal(imported?.type, "http");
      if (imported?.type !== "http") return;
      assert.isDefined(imported.gateway?.native?.grant);
      assert.deepStrictEqual(imported.headers, [
        { name: "Authorization", sensitive: true, value: "replacement" },
        { name: "X-Team", sensitive: false, value: "${TEAM}" },
      ]);
      assert.equal(yield* fs.readFileString(file), original);
      yield* fs.writeFileString(
        file,
        original.replace('"Authorization":', '"Host":"local","Authorization":'),
      );
      const changedSource = yield* service.preview(input).pipe(Effect.flip);
      assert.include(changedSource.message, "docs-3");

      const beforeAdd = yield* service.preview(fromAgent);
      const existing = {
        enabled: false,
        transport: {
          type: "http",
          url: "https://global.example/mcp",
          headers: [],
          oauth: { clientId: "existing-client" },
        },
      } as const;
      yield* settings.updateSettings({ mcpServers: { "global-docs-3": existing } });
      const staleImport = yield* service
        .apply({ ...fromAgent, revision: beforeAdd.revision })
        .pipe(Effect.flip);
      assert.include(staleImport.message, "preview changed");
      const reuse = yield* service.preview(fromAgent);
      assert.equal(reuse.name, "global-docs-3");
      assert.isUndefined(reuse.native);
      assert.isFalse(reuse.enabled);
      assert.isTrue(reuse.usesCustomOAuth);
      yield* service.apply({ ...fromAgent, revision: reuse.revision });
      assert.deepStrictEqual((yield* settings.getSettings).mcpServers, {
        "docs-2": direct,
        "global-docs-3": { ...existing, transport: { ...existing.transport, gateway: {} } },
      });
      assert.isTrue((yield* service.preview(fromAgent)).applied);
      yield* settings.updateSettings({
        mcpServers: { "global-docs": existing },
      });
      const ambiguous = yield* service.preview(fromAgent).pipe(Effect.flip);
      assert.include(ambiguous.message, "saved CCode copy");

      const configure = (clientId: string) =>
        settings.updateSettings({
          mcpServers: {
            custom: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://custom.example/mcp",
                headers: [],
                oauth: {
                  clientId,
                  clientSecret: { value: "fixture-oauth-secret", sensitive: true },
                },
              },
            },
          },
        });
      const configured = { source: { kind: "configured", name: "custom" } } as const;
      yield* configure("old-client");
      const configuredPreview = yield* service.preview(configured);
      assert.notInclude(JSON.stringify(configuredPreview), "fixture-oauth-secret");
      yield* configure("new-client");
      const changedOAuth = yield* service
        .apply({ ...configured, revision: configuredPreview.revision })
        .pipe(Effect.flip);
      assert.include(changedOAuth.message, "preview changed");
      const refreshed = yield* service.preview(configured);
      yield* service.apply({ ...configured, revision: refreshed.revision });
      const updated = (yield* settings.getSettings).mcpServers.custom?.transport;
      assert.equal(updated?.type, "http");
      if (updated?.type === "http") {
        assert.equal(updated.oauth?.clientId, "new-client");
        assert.equal(updated.oauth?.clientSecret?.value, "fixture-oauth-secret");
      }
    }).pipe(
      Effect.provide(
        McpServerMigration.layer.pipe(
          Layer.provide(AgentMcpServers.layer),
          Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(
            Layer.effect(
              Projects.ProjectService,
              Effect.map(Projects.ProjectService, (real) =>
                Projects.ProjectService.of({
                  ...real,
                  getShell: () => Effect.succeedSome(project),
                  listShells: () => Effect.succeed([project]),
                }),
              ),
            ).pipe(
              Layer.provide(
                McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-agent-mcp-servers-" }),
              ),
            ),
          ),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer))),
);

it.effect("reads each enabled provider instance's own home, not the default one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const server = (arg: string) => ({ command: "echo", args: [arg] });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "server-a": server("a") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".claude_personal"));
    yield* fs.writeFileString(
      path.join(home, ".claude_personal", ".claude.json"),
      JSON.stringify({ mcpServers: { "server-b": server("b") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.codex-default]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex-t3-native"));
    yield* fs.writeFileString(
      path.join(home, ".codex-t3-native", "config.toml"),
      '[mcp_servers.codex-native]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers
      .list()
      .pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
    assert.deepStrictEqual(servers.map(({ name }) => name).toSorted(), [
      "codex-native",
      "server-b",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("claude_personal")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: "~/.claude_personal" },
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { homePath: "~/.codex-t3-native" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads CODEX_HOME's config for a shadow home with no home path, as Codex does", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const codexHome = path.join(home, "data-codex");
    yield* fs.makeDirectory(codexHome);
    yield* fs.writeFileString(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.from-codex-home]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.from-default-home]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers
      .list()
      .pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, { CODEX_HOME: codexHome }),
      );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["from-codex-home"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { setupMode: "existing", shadowHomePath: "~/.codex-work" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const serverNamesWith = (
  settings: (home: string) => Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), text);
    }
    const { servers } = yield* AgentMcpServers.AgentMcpServers.pipe(
      Effect.flatMap((agentServers) => agentServers.list()),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings(home))),
        ),
      ),
    );
    return servers.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("reads an instance turned off machine-wide but enabled for a project", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {
          [ProjectId.make("project-1")]: {
            providerInstances: { [ProviderInstanceId.make("claudeAgent")]: { enabled: true } },
          },
        },
      }),
      { ".claude.json": JSON.stringify({ mcpServers: { "project-only": { command: "echo" } } }) },
    );
    assert.deepStrictEqual(names, ["project-only"]);
  }),
);

it.effect("reads managed Codex's own home, not an instance CODEX_HOME it overrides", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
            environment: [{ name: "CODEX_HOME", value: `${home}/other`, sensitive: false }],
          },
        },
      }),
      {
        ".codex/config.toml": '[mcp_servers.managed-home]\ncommand = "echo"\n',
        "other/config.toml": '[mcp_servers.other-home]\ncommand = "echo"\n',
      },
    );
    assert.deepStrictEqual(names, ["managed-home"]);
  }),
);

it("keeps a Codex server with blank names, skipping only the blank entries", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
env_vars = ["   ", " NOTES_HOME "]

[mcp_servers.api]
url = "https://api.example/mcp"

[mcp_servers.api.http_headers]
"   " = "sk-blank"
" X-Api-Key " = "sk-one"
"x-api-key" = "sk-two"

[mcp_servers.api.env_http_headers]
"" = "TENANT_ID"
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, valuesToEnter }) => ({ name, transport, valuesToEnter })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: [],
          env: [{ name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false }],
        },
        valuesToEnter: [],
      },
      {
        name: "api",
        transport: {
          type: "http",
          url: "https://api.example/mcp",
          headers: [
            { name: "X-Api-Key", value: "", sensitive: true },
            { name: "x-api-key", value: "", sensitive: true },
          ],
        },
        valuesToEnter: ["X-Api-Key header", "x-api-key header"],
      },
    ],
  );
});

it.effect("expands ~/ in an instance CLAUDE_CONFIG_DIR as Claude's launch does", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: "~/custom-claude", sensitive: false },
            ],
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
      }),
      {
        "custom-claude/.claude.json": JSON.stringify({
          mcpServers: { "custom-home": { command: "echo" } },
        }),
      },
    );
    assert.deepStrictEqual(names, ["custom-home"]);
  }),
);
