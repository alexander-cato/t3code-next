import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import {
  McpMigrationError,
  isSuggestedMcpServerName,
  mcpGatewayMigrationOrigin,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServers as AgentMcpServerList,
  type McpHttpTransport,
  type McpServerProjectOverride,
  type McpServerTransport,
  type McpMigrationApplyInput,
  type McpMigrationInput,
  type McpMigrationPreview,
  type McpMigrationResult,
} from "@t3tools/contracts/agentTools";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ServerSettings } from "@t3tools/contracts/settings";

export class McpServerMigration extends Context.Service<
  McpServerMigration,
  {
    readonly discover: (
      projectId?: ProjectId,
    ) => Effect.Effect<AgentMcpServerList, McpMigrationError>;
    readonly preview: (
      input: McpMigrationInput,
    ) => Effect.Effect<McpMigrationPreview, McpMigrationError>;
    readonly apply: (
      input: McpMigrationApplyInput,
    ) => Effect.Effect<McpMigrationResult, McpMigrationError>;
  }
>()("t3/mcp/McpServerMigration") {}

const fail = (message: string) => new McpMigrationError({ message });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const jsonBytes = (value: Schema.Json) =>
  encodeJson(value).pipe(
    Effect.map((json) => new TextEncoder().encode(json)),
    Effect.mapError(() => fail("Couldn't encode the MCP migration preview.")),
  );

const own = <A>(record: Readonly<Record<string, A>>, name: string) =>
  Object.hasOwn(record, name) ? record[name] : undefined;
const forbiddenHeaders = new Set([
  "host",
  "mcp-session-id",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "transfer-encoding",
  "upgrade",
  "trailer",
  "te",
]);

function matchesMigratedHeaders(
  source: McpHttpTransport["headers"],
  saved: McpHttpTransport["headers"],
) {
  if (source.length !== saved.length) return false;
  const unmatched = [...saved];
  return source.every((header) => {
    const index = unmatched.findIndex(
      (entry) =>
        entry.name.toLowerCase() === header.name.toLowerCase() &&
        (header.sensitive ? entry.sensitive : entry.value === header.value),
    );
    if (index === -1) return false;
    unmatched.splice(index, 1);
    return true;
  });
}

const make = Effect.gen(function* () {
  const discovery = yield* AgentMcpServers.AgentMcpServers;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const signingKey = yield* mac.generateKey(Mac.hmacSha256).pipe(Effect.orDie);

  const projectFor = Effect.fn("McpServerMigration.projectFor")(function* (projectId: ProjectId) {
    const project = yield* projects
      .getShell(projectId)
      .pipe(Effect.mapError(() => fail("Couldn't read the destination project.")));
    if (Option.isNone(project) || project.value.archivedAt != null)
      return yield* fail("The destination project was not found.");
    return project.value;
  });

  const projectMatches = (
    projectRoot: string | undefined,
    nativeRoot: string | undefined,
    home: string,
  ) => {
    if (projectRoot === undefined || nativeRoot === undefined) return projectRoot === nativeRoot;
    const expanded =
      nativeRoot.startsWith("~/") || nativeRoot === "~" ? home + nativeRoot.slice(1) : nativeRoot;
    return (
      normalizeProjectPathForComparison(expanded) === normalizeProjectPathForComparison(projectRoot)
    );
  };

  const discover = Effect.fn("McpServerMigration.discover")(function* (projectId?: ProjectId) {
    const project = projectId === undefined ? undefined : yield* projectFor(projectId);
    const home = yield* HostProcess.HomeDirectory;
    const { servers } = yield* discovery.list(project?.workspaceRoot);
    return {
      servers: servers.flatMap((server) => {
        const sources = server.sources.filter((source) =>
          projectMatches(project?.workspaceRoot, source.project, home),
        );
        return sources.length === 0 ? [] : [{ ...server, sources }];
      }),
    };
  });

  const readSource = Effect.fn("McpServerMigration.readSource")(function* (
    input: McpMigrationInput,
  ) {
    const project = input.projectId === undefined ? undefined : yield* projectFor(input.projectId);
    if (input.source.kind === "configured") return { project };
    const { name, source } = input.source;
    const home = yield* HostProcess.HomeDirectory;
    if (!projectMatches(project?.workspaceRoot, source.project, home)) {
      return yield* fail("Select the CCode project that matches this server's native scope.");
    }
    const roots =
      project === undefined
        ? (yield* projects
            .listShells()
            .pipe(
              Effect.mapError(() => fail("Couldn't read the environment's projects.")),
            )).flatMap((entry) => (entry.archivedAt == null ? [entry.workspaceRoot] : []))
        : [project.workspaceRoot];
    const servers = yield* discovery.readConfigs(roots);
    const found = servers.find(
      (server) =>
        server.name === name &&
        server.sources.some(
          (candidate) =>
            candidate.driver === source.driver &&
            candidate.file === source.file &&
            candidate.project === source.project,
        ),
    );
    if (found === undefined)
      return yield* fail("This native entry changed. Refresh the inventory and preview it again.");
    const nativeSource = found.sources.find(
      (candidate) =>
        candidate.driver === source.driver &&
        candidate.file === source.file &&
        candidate.project === source.project,
    )!;
    return {
      project,
      found,
      nativeSource,
      nativeNames: servers
        .filter(
          (server) =>
            project === undefined ||
            server.sources.some(
              (entry) =>
                entry.project === undefined ||
                projectMatches(project.workspaceRoot, entry.project, home),
            ),
        )
        .flatMap(({ name }) => [name, suggestMcpServerName(name, new Set())]),
      sourceKey: yield* jsonBytes([name, source.driver, source.file, source.project ?? null]).pipe(
        Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
      ),
    };
  });

  const plan = Effect.fn("McpServerMigration.plan")(function* (
    current: ServerSettings,
    input: McpMigrationInput,
    source: Effect.Success<ReturnType<typeof readSource>>,
  ) {
    const gatewayEnabled =
      managedCapabilityDenial(settings.managedPolicy, "mcpGateway") === undefined;
    const configs =
      input.projectId === undefined
        ? current.mcpServers
        : (current.projectSettingsOverrides[input.projectId]?.mcpServers ?? {});
    const configured =
      input.source.kind === "configured"
        ? own<McpServerProjectOverride>(configs, input.source.name)
        : undefined;
    const native: AgentMcpServer | undefined = source.found;
    const transport = native?.transport ?? configured?.transport;
    const taken = new Set([
      ...(source.nativeNames ?? []),
      ...Object.keys(current.mcpServers),
      ...Object.values(current.projectSettingsOverrides).flatMap((entry) =>
        Object.keys(entry.mcpServers ?? {}),
      ),
    ]);
    const base = suggestMcpServerName(input.source.name, new Set());
    const prior =
      source.sourceKey === undefined
        ? undefined
        : Object.entries(configs).find(
            ([, entry]) =>
              entry.transport?.type === "http" &&
              entry.transport.gateway?.native?.source === source.sourceKey,
          );
    const savedTransport = prior?.[1].transport;
    if (
      prior !== undefined &&
      savedTransport?.type === "http" &&
      (transport?.type !== "http" ||
        transport.url !== savedTransport.url ||
        !matchesMigratedHeaders(transport.headers, savedTransport.headers))
    ) {
      return yield* fail(
        `The native entry has changed since it was copied to ${prior[0]}. Review that gateway server before migrating again.`,
      );
    }
    const origin =
      transport?.type === "http" ? mcpGatewayMigrationOrigin(transport.url) : undefined;
    if (transport?.type !== "http" || origin === undefined) {
      return yield* fail(
        "Gateway migration requires a Streamable HTTP endpoint at an HTTPS or loopback HTTP address without URL credentials.",
      );
    }
    const headerNames = new Set(transport.headers.map(({ name }) => name.toLowerCase()));
    if (headerNames.size !== transport.headers.length) {
      return yield* fail(
        "This server has duplicate HTTP header names. Use one value per header before migrating.",
      );
    }
    if (transport.headers.some(({ name }) => forbiddenHeaders.has(name.toLowerCase()))) {
      return yield* fail("This server uses a connection header the gateway cannot forward.");
    }
    // A previous Add to CCode or a different provider's migration has no matching source key.
    const matches =
      native === undefined || prior !== undefined
        ? []
        : Object.entries(configs).filter(
            ([name, entry]) =>
              isSuggestedMcpServerName(native.name, name) &&
              entry.transport?.type === "http" &&
              entry.transport.url === transport.url &&
              matchesMigratedHeaders(transport.headers, entry.transport.headers),
          );
    if (
      matches.length > 1 ||
      (matches.length === 1 && transport.headers.some((h) => h.sensitive))
    ) {
      return yield* fail(
        "A matching server already exists in CCode. Choose Use gateway on the saved CCode copy you want to use.",
      );
    }
    const [match] = matches;
    const existing = configured ?? match?.[1];
    const destination: McpServerTransport = match?.[1].transport ?? transport;
    if (destination.type !== "http") return yield* fail("The saved server is no longer HTTP.");
    const importing = existing === undefined;
    const name =
      input.source.kind === "configured"
        ? input.source.name
        : (prior?.[0] ?? match?.[0] ?? suggestMcpServerName(input.source.name, taken));
    const enabled = existing?.enabled ?? source.nativeSource?.disabled !== true;
    const applied = prior !== undefined || destination.gateway !== undefined;
    const headers = destination.headers.map(({ name, value, sensitive }) => {
      if (!importing) return { name, action: "keep" as const };
      if (sensitive) return { name, action: "enter" as const };
      return { name, action: "reference" as const, reference: value };
    });
    const revision = yield* jsonBytes([
      input.projectId ?? null,
      input.source.kind,
      input.source.name,
      source.sourceKey ?? null,
      importing,
      name,
      destination,
      gatewayEnabled,
      enabled,
      headers,
      native?.dropped ?? null,
      destination.oauth !== undefined,
    ]).pipe(
      Effect.flatMap((bytes) => mac.sign(signingKey, bytes)),
      Effect.map(Hex.encode),
      Effect.catchTags({
        CryptoError: () => Effect.fail(fail("Couldn't sign the MCP migration preview.")),
      }),
    );
    return {
      transport: destination,
      preview: {
        revision,
        name,
        ...(importing && !applied && name !== base && taken.has(base) ? { conflict: base } : {}),
        ...(source.project === undefined ? {} : { project: source.project.title }),
        origin,
        enabled,
        gatewayEnabled,
        applied,
        ...(!importing || source.nativeSource === undefined
          ? {}
          : {
              native: { source: source.nativeSource, cutover: "unavailable" as const },
            }),
        headers,
        omitted: importing ? (native?.dropped ?? []) : [],
        usesCustomOAuth: destination.oauth !== undefined,
      } satisfies McpMigrationPreview,
    };
  });

  const preview = Effect.fn("McpServerMigration.preview")(function* (input: McpMigrationInput) {
    const source = yield* readSource(input);
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => fail("Couldn't read the MCP settings.")),
    );
    return (yield* plan(current, input, source)).preview;
  });

  const apply = Effect.fn("McpServerMigration.apply")(function* (input: McpMigrationApplyInput) {
    let result: McpMigrationResult | undefined;
    yield* settings
      .changeMcpServer(input.projectId, (current, stored) =>
        Effect.gen(function* () {
          const source = yield* readSource(input);
          const { preview, transport } = yield* plan(current, input, source);
          if (preview.applied) {
            result = { name: preview.name, applied: false };
            return undefined;
          }
          if (!preview.gatewayEnabled)
            return yield* fail("An administrator has disabled the MCP gateway.");
          if (input.revision !== preview.revision)
            return yield* fail("The preview changed. Refresh it before applying.");
          const required = new Set(
            preview.headers.filter((header) => header.action === "enter").map(({ name }) => name),
          );
          const supplied = input.headers ?? {};
          if (
            Object.keys(supplied).some((name) => !required.has(name)) ||
            [...required].some((name) => !own(supplied, name)?.trim())
          ) {
            return yield* fail("Enter each of the required header values.");
          }
          const storedConfigs =
            input.projectId === undefined
              ? stored.mcpServers
              : (stored.projectSettingsOverrides[input.projectId]?.mcpServers ?? {});
          const transportToSave: McpServerTransport | undefined =
            preview.native !== undefined
              ? transport
              : own<McpServerProjectOverride>(storedConfigs, preview.name)?.transport;
          if (transportToSave?.type !== "http") {
            return yield* fail("An administrator manages the destination MCP settings.");
          }
          const headers = transportToSave.headers.map((header) =>
            required.has(header.name)
              ? { name: header.name, value: supplied[header.name]!, sensitive: true }
              : header,
          );
          if (preview.native !== undefined) {
            yield* Effect.try({
              try: () => new Headers(headers.map(({ name, value }) => [name, value])),
              catch: () => fail("A header name or value is invalid."),
            });
          }
          const gateway: McpHttpTransport["gateway"] =
            preview.native === undefined || source.sourceKey === undefined
              ? {}
              : { native: { source: source.sourceKey, grant: yield* random.uuidV4() } };
          result = { name: preview.name, applied: true };
          return {
            name: preview.name,
            server: {
              enabled: preview.enabled,
              transport: { ...transportToSave, headers, gateway },
            },
          };
        }),
      )
      .pipe(
        Effect.catchTags({
          ServerSettingsError: (error) =>
            Effect.fail(
              fail(
                error.managedSetting === undefined
                  ? "Couldn't save the MCP migration."
                  : "An administrator manages the destination MCP settings.",
              ),
            ),
        }),
      );
    return result!;
  });

  return McpServerMigration.of({ discover, preview, apply });
});

export const layer = Layer.effect(McpServerMigration, make);
