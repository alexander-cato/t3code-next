// @effect-diagnostics nodeBuiltinImport:off - Effect has no junction symlink, lstat, or synchronous hash helper.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { AntigravityAuthMethod, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Antigravity in Settings before you continue.";

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxStdoutLineBytes = 16 * 1024 * 1024;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
}

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a GCP project and location, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string) {
  return new AcpErrors.AcpTransportError({ detail, cause: undefined });
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Per-process temp folders from earlier releases; the driver only sweeps leftovers here. */
  readonly runtimeTemp: string;
}

/** Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems. */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(instanceId)));
  return {
    profile: path.join(stateDir, "providers", "antigravity", key),
    runtimeTemp: path.join(stateDir, "antigravity-tmp", key.slice(0, 12)),
  } satisfies AntigravityInstanceDirectories;
});

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Windows treats environment keys as case-insensitive. Remove aliases too.
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
    // entry for every profile, unless it believes it runs over SSH. Sign-in then uses `--login`.
    ...(auth.authMethod === "oauth-personal"
      ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
}

/** Bundled Python may look for certificates at paths absent on this Linux distribution. */
export const resolveAntigravityCaBundle = Effect.fn("resolveAntigravityCaBundle")(function* (
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
) {
  if (platform !== "linux") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Relative paths would resolve differently when the agent runs in the project directory.
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * `agy usage` ignores GEMINI_HOME and reads its sign-in under `$HOME/.gemini`, so `home` points it
 * at a private copy of the instance's token. Without `home` the CLI reads the sign-in it stores
 * itself: macOS finds the Keychain through the real HOME.
 */
export function antigravityUsageEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  home: string | undefined,
  caBundlePath: string | undefined,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  return {
    ...environment,
    ...(caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: caBundlePath }
      : {}),
    ...(home === undefined ? {} : { HOME: home, USERPROFILE: home }),
    // The session's storage hint, so the read uses the same store: a token file where the CLI
    // honors the hint, else the keyring entry every profile shares.
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

class AntigravitySkillLinkError extends Schema.TaggedError<AntigravitySkillLinkError>()(
  "AntigravitySkillLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

class AntigravitySkillSyncError extends Schema.TaggedError<AntigravitySkillSyncError>()(
  "AntigravitySkillSyncError",
  { target: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not sync Antigravity user skills at ${this.target}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "skills.json"],
  ["config", "mcp_config.json"],
] as const;

const SKILL_COPIES_FILE = ".t3-skill-copies.json";
const SKILL_STAGING_DIR = ".t3-skill-staging";
const SKILL_ROOT_KEYS = ["config/skills", "antigravity-cli/skills"] as const;
const MAX_SKILL_SYNC_DEPTH = 16;
const MAX_SKILL_SYNC_ENTRIES = 5_000;
const MAX_SKILL_SYNC_BYTES = 64 * 1024 * 1024;
const MAX_SKILL_SYNC_FILE_BYTES = 8 * 1024 * 1024;

const SkillCopiesJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
);
const decodeSkillCopies = Schema.decodeUnknownOption(SkillCopiesJson);
const encodeSkillCopies = Schema.encodeSync(SkillCopiesJson);

const skillSyncQueueByProfile = new Map<string, Promise<void>>();

function withProfileSkillSyncLock(profileKey: string, task: () => Promise<void>): Promise<void> {
  const previous = skillSyncQueueByProfile.get(profileKey) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  const tail = current.catch(() => undefined);
  skillSyncQueueByProfile.set(profileKey, tail);
  return current.finally(() => {
    if (skillSyncQueueByProfile.get(profileKey) === tail) {
      skillSyncQueueByProfile.delete(profileKey);
    }
  });
}

async function statOptional(target: string): Promise<NodeFS.Stats | undefined> {
  try {
    return await NodeFSP.stat(target);
  } catch {
    return undefined;
  }
}

async function lstatOptional(target: string): Promise<NodeFS.Stats | undefined> {
  try {
    return await NodeFSP.lstat(target);
  } catch {
    return undefined;
  }
}

async function realpathOptional(target: string): Promise<string | undefined> {
  try {
    return await NodeFSP.realpath(target);
  } catch {
    return undefined;
  }
}

interface MaterializedSkillNode {
  readonly kind: "file" | "directory";
  readonly relativePath: string;
  readonly sourcePath: string;
  readonly realPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly executable: boolean;
}

type CollectSkillResult =
  | { readonly status: "skip" }
  | { readonly status: "budget-exceeded"; readonly reason: string }
  | {
      readonly status: "ok";
      readonly topKind: "file" | "directory";
      readonly nodes: ReadonlyArray<MaterializedSkillNode>;
      readonly fingerprint: string;
      readonly bytes: number;
    };

function isSafeSkillEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function isWithinSkillRoot(
  path: Path.Path,
  root: string,
  candidate: string,
  windows: boolean,
): boolean {
  const normalizedRoot = windows ? root.toLowerCase() : root;
  const normalizedCandidate = windows ? candidate.toLowerCase() : candidate;
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !relative.startsWith("../") &&
      !relative.startsWith("..\\") &&
      !path.isAbsolute(relative))
  );
}

async function removeManagedSkillEntry(
  path: Path.Path,
  destDir: string,
  entryName: string,
): Promise<void> {
  if (!isSafeSkillEntryName(entryName)) return;
  const target = path.join(destDir, entryName);
  if (path.dirname(target) !== destDir || target === destDir) return;
  await NodeFSP.rm(target, { recursive: true, force: true });
}

function sanitizeRootManifest(
  root: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!root) return clean;
  for (const [key, value] of Object.entries(root)) {
    if (isSafeSkillEntryName(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

async function collectMaterializedSkillEntry(
  path: Path.Path,
  entryPath: string,
  remainingBudget: { readonly entries: number; readonly bytes: number },
  windows: boolean,
): Promise<CollectSkillResult> {
  const realRoot = await realpathOptional(entryPath);
  if (realRoot === undefined) return { status: "skip" };
  const rootStat = await statOptional(realRoot);
  if (rootStat === undefined) return { status: "skip" };

  if (!rootStat.isFile() && !rootStat.isDirectory()) {
    return { status: "skip" };
  }

  const nodes: MaterializedSkillNode[] = [];
  let totalBytes = 0;

  if (rootStat.isFile()) {
    if (rootStat.size > MAX_SKILL_SYNC_FILE_BYTES || rootStat.size > remainingBudget.bytes) {
      return {
        status: "budget-exceeded",
        reason: `Skill file exceeds sync byte limit (${rootStat.size} bytes).`,
      };
    }
    if (remainingBudget.entries < 1) {
      return { status: "budget-exceeded", reason: "Skill sync entry limit reached." };
    }
    nodes.push({
      kind: "file",
      relativePath: "",
      sourcePath: realRoot,
      realPath: realRoot,
      size: rootStat.size,
      mtimeMs: rootStat.mtimeMs,
      executable: (rootStat.mode & 0o111) !== 0,
    });
    totalBytes = rootStat.size;
  } else {
    if (remainingBudget.entries < 1) {
      return { status: "budget-exceeded", reason: "Skill sync entry limit reached." };
    }
    nodes.push({
      kind: "directory",
      relativePath: "",
      sourcePath: realRoot,
      realPath: realRoot,
      size: 0,
      mtimeMs: 0,
      executable: false,
    });

    const walkDirectory = async (
      directory: string,
      relativePrefix: string,
      depth: number,
      ancestors: ReadonlySet<string>,
    ): Promise<{ readonly exceeded?: string }> => {
      if (depth >= MAX_SKILL_SYNC_DEPTH) {
        return { exceeded: `Skill directory exceeds max depth of ${MAX_SKILL_SYNC_DEPTH}.` };
      }
      let children: string[];
      try {
        children = (await NodeFSP.readdir(directory)).toSorted();
      } catch {
        return {};
      }
      for (const childName of children) {
        if (childName === ".git" || childName === ".DS_Store") continue;
        const childPath = path.join(directory, childName);
        const childRealPath = await realpathOptional(childPath);
        if (childRealPath === undefined || ancestors.has(childRealPath)) continue;
        if (!isWithinSkillRoot(path, realRoot, childRealPath, windows)) continue;
        const childStat = await statOptional(childRealPath);
        if (childStat === undefined) continue;
        if (!childStat.isFile() && !childStat.isDirectory()) continue;

        if (nodes.length + 1 > remainingBudget.entries) {
          return { exceeded: "Skill sync entry limit reached." };
        }
        const childRelative = relativePrefix ? `${relativePrefix}/${childName}` : childName;
        if (childStat.isFile()) {
          if (childStat.size > MAX_SKILL_SYNC_FILE_BYTES) {
            return {
              exceeded: `Skill file ${childRelative} exceeds ${MAX_SKILL_SYNC_FILE_BYTES} bytes.`,
            };
          }
          if (totalBytes + childStat.size > remainingBudget.bytes) {
            return { exceeded: "Skill sync total byte limit reached." };
          }
          totalBytes += childStat.size;
          nodes.push({
            kind: "file",
            relativePath: childRelative,
            sourcePath: childRealPath,
            realPath: childRealPath,
            size: childStat.size,
            mtimeMs: childStat.mtimeMs,
            executable: (childStat.mode & 0o111) !== 0,
          });
        } else {
          nodes.push({
            kind: "directory",
            relativePath: childRelative,
            sourcePath: childRealPath,
            realPath: childRealPath,
            size: 0,
            mtimeMs: 0,
            executable: false,
          });
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(childRealPath);
          const nested = await walkDirectory(
            childRealPath,
            childRelative,
            depth + 1,
            nextAncestors,
          );
          if (nested.exceeded !== undefined) return nested;
        }
      }
      return {};
    };

    const walked = await walkDirectory(realRoot, "", 0, new Set([realRoot]));
    if (walked.exceeded !== undefined) {
      return { status: "budget-exceeded", reason: walked.exceeded };
    }
  }

  const hash = NodeCrypto.createHash("sha256");
  const sorted = [...nodes].toSorted((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
  for (const node of sorted) {
    hash.update(
      `${node.kind}\0${node.relativePath}\0${node.realPath}\0${node.size}\0${node.mtimeMs}\0${node.executable ? "1" : "0"}\n`,
    );
  }
  return {
    status: "ok",
    topKind: rootStat.isDirectory() ? "directory" : "file",
    nodes,
    fingerprint: hash.digest("hex"),
    bytes: totalBytes,
  };
}

async function materializeAndSwapSkillEntry(input: {
  readonly path: Path.Path;
  readonly stagingRoot: string;
  readonly destDir: string;
  readonly destEntry: string;
  readonly nodes: ReadonlyArray<MaterializedSkillNode>;
  readonly destExists: boolean;
  readonly windows: boolean;
}): Promise<void> {
  await NodeFSP.mkdir(input.stagingRoot, {
    recursive: true,
    ...(input.windows ? {} : { mode: 0o700 }),
  });
  const runDir = await NodeFSP.mkdtemp(input.path.join(input.stagingRoot, "run-"));
  const stagedEntry = input.path.join(runDir, "staged");
  const backupEntry = input.path.join(runDir, "previous");
  try {
    for (const node of input.nodes) {
      const targetPath = node.relativePath
        ? input.path.join(stagedEntry, ...node.relativePath.split("/"))
        : stagedEntry;
      if (node.kind === "directory") {
        await NodeFSP.mkdir(targetPath, {
          recursive: true,
          ...(input.windows ? {} : { mode: 0o700 }),
        });
      } else {
        await NodeFSP.mkdir(input.path.dirname(targetPath), {
          recursive: true,
          ...(input.windows ? {} : { mode: 0o700 }),
        });
        await NodeFSP.copyFile(node.sourcePath, targetPath);
        if (!input.windows) {
          await NodeFSP.chmod(targetPath, node.executable ? 0o700 : 0o600);
        }
      }
    }
    await NodeFSP.mkdir(input.destDir, {
      recursive: true,
      ...(input.windows ? {} : { mode: 0o700 }),
    });
    let movedAside = false;
    if (input.destExists) {
      await NodeFSP.rename(input.destEntry, backupEntry);
      movedAside = true;
    }
    try {
      await NodeFSP.rename(stagedEntry, input.destEntry);
    } catch (error) {
      if (movedAside) {
        await NodeFSP.rename(backupEntry, input.destEntry).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    await NodeFSP.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface SkillSyncWarning {
  readonly message: string;
  readonly detail: Record<string, unknown>;
}

const emptySkillCopies: Readonly<Record<string, Readonly<Record<string, string>>>> = {};

async function writeSkillCopiesManifestAtomically(input: {
  readonly profileDirectory: string;
  readonly manifestPath: string;
  readonly contents: string;
  readonly windows: boolean;
}): Promise<void> {
  await NodeFSP.mkdir(input.profileDirectory, {
    recursive: true,
    ...(input.windows ? {} : { mode: 0o700 }),
  });
  const tempManifest = `${input.manifestPath}.tmp-${NodeCrypto.randomUUID()}`;
  try {
    await NodeFSP.writeFile(tempManifest, input.contents, "utf8");
    if (!input.windows) {
      await NodeFSP.chmod(tempManifest, 0o600);
    }
    await NodeFSP.rename(tempManifest, input.manifestPath);
  } catch (error) {
    await NodeFSP.rm(tempManifest, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function unlinkSkillDirectoryLink(destDir: string, windows: boolean): Promise<void> {
  try {
    await NodeFSP.unlink(destDir);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (windows && (code === "EPERM" || code === "EISDIR")) {
      // Remove only the Windows directory junction / symlink reparse point; never recurse into ~/.gemini.
      await NodeFSP.rmdir(destDir);
      return;
    }
    throw error;
  }
}

async function syncAntigravitySkillRoot(input: {
  readonly path: Path.Path;
  readonly srcDir: string;
  readonly destDir: string;
  readonly stagingRoot: string;
  readonly previousRoot: Readonly<Record<string, string>>;
  readonly windows: boolean;
  readonly warnings: Array<SkillSyncWarning>;
  readonly onPreClaimEntry: (entryName: string) => Promise<void>;
}): Promise<{
  readonly rootManifest: Record<string, string>;
  readonly hasManagedEntries: boolean;
}> {
  const { path, srcDir, destDir, stagingRoot, previousRoot, windows, warnings, onPreClaimEntry } =
    input;
  const sanitizedPrevious = sanitizeRootManifest(previousRoot);
  const nextRoot: Record<string, string> = {};
  let hasManagedEntries = false;

  try {
    let destStat = await lstatOptional(destDir);
    if (destStat?.isSymbolicLink()) {
      await unlinkSkillDirectoryLink(destDir, windows);
      destStat = undefined;
    } else if (destStat !== undefined && !destStat.isDirectory()) {
      warnings.push({
        message: "Antigravity profile skill path is not a directory.",
        detail: { destDir },
      });
      return { rootManifest: nextRoot, hasManagedEntries };
    }

    let srcStat: NodeFS.Stats | undefined;
    try {
      srcStat = await NodeFSP.stat(srcDir);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
      srcStat = undefined;
    }
    if (srcStat === undefined || !srcStat.isDirectory()) {
      if (destStat?.isDirectory()) {
        for (const oldName of Object.keys(sanitizedPrevious)) {
          await removeManagedSkillEntry(path, destDir, oldName);
        }
      }
      return { rootManifest: nextRoot, hasManagedEntries };
    }

    const sourceEntries = (await NodeFSP.readdir(srcDir))
      .filter((name) => name !== ".DS_Store" && name !== ".git" && isSafeSkillEntryName(name))
      .toSorted();
    const budget = { entries: MAX_SKILL_SYNC_ENTRIES, bytes: MAX_SKILL_SYNC_BYTES };
    const skippedOrErrored = new Set<string>();

    for (const entryName of sourceEntries) {
      const srcEntry = path.join(srcDir, entryName);
      const destEntry = path.join(destDir, entryName);
      const priorFingerprint = sanitizedPrevious[entryName];
      let claimed = priorFingerprint !== undefined;
      try {
        const destEntryStat = await lstatOptional(destEntry);
        if (destEntryStat !== undefined && priorFingerprint === undefined) {
          continue;
        }

        const collected = await collectMaterializedSkillEntry(path, srcEntry, budget, windows);
        if (collected.status === "skip") continue;
        if (collected.status === "budget-exceeded") {
          warnings.push({
            message: "Skipped syncing Antigravity user skill over limit.",
            detail: { srcEntry, reason: collected.reason },
          });
          if (priorFingerprint !== undefined && destEntryStat !== undefined) {
            nextRoot[entryName] = priorFingerprint;
            hasManagedEntries = true;
          }
          skippedOrErrored.add(entryName);
          continue;
        }
        budget.entries -= collected.nodes.length;
        budget.bytes -= collected.bytes;

        const kindMatches =
          destEntryStat !== undefined &&
          !destEntryStat.isSymbolicLink() &&
          (collected.topKind === "directory"
            ? destEntryStat.isDirectory()
            : destEntryStat.isFile());
        if (kindMatches && priorFingerprint === collected.fingerprint) {
          nextRoot[entryName] = priorFingerprint;
          hasManagedEntries = true;
          continue;
        }

        if (destEntryStat === undefined && priorFingerprint === undefined) {
          await onPreClaimEntry(entryName);
          claimed = true;
        }
        await materializeAndSwapSkillEntry({
          path,
          stagingRoot,
          destDir,
          destEntry,
          nodes: collected.nodes,
          destExists: destEntryStat !== undefined,
          windows,
        });
        nextRoot[entryName] = collected.fingerprint;
        hasManagedEntries = true;
      } catch (error) {
        warnings.push({
          message: "Could not sync Antigravity user skill into profile.",
          detail: { srcEntry, destEntry, error },
        });
        if (claimed && (await lstatOptional(destEntry)) !== undefined) {
          nextRoot[entryName] = priorFingerprint ?? "";
          hasManagedEntries = true;
        }
        skippedOrErrored.add(entryName);
      }
    }

    for (const oldName of Object.keys(sanitizedPrevious)) {
      if (nextRoot[oldName] !== undefined || skippedOrErrored.has(oldName)) continue;
      await removeManagedSkillEntry(path, destDir, oldName);
    }
  } catch (error) {
    warnings.push({
      message: "Antigravity user skills are not synced into the profile.",
      detail: { srcDir, destDir, error },
    });
    const preservedRoot = { ...sanitizedPrevious, ...nextRoot };
    return {
      rootManifest: preservedRoot,
      hasManagedEntries: hasManagedEntries || Object.keys(preservedRoot).length > 0,
    };
  }

  return { rootManifest: nextRoot, hasManagedEntries };
}

/**
 * Antigravity's hardcoded protection boundary denies `read_file` whenever a skill symlink resolves
 * outside `<GEMINI_HOME>/config/skills/`. Materialize user skills as real copies inside the profile.
 */
export const syncAntigravityUserSkills = Effect.fn("syncAntigravityUserSkills")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, never, Path.Path> {
  const path = yield* Path.Path;
  const profileDirectory = path.resolve(input.profileDirectory);
  const windows = (input.platform ?? HostProcess.Platform.defaultValue()) === "win32";
  const userGemini = path.join(input.userHome, ".gemini");
  const destRoots = antigravityUserSkillDirectories(path, profileDirectory);
  const srcRoots = antigravityUserSkillDirectories(path, userGemini);
  const manifestPath = path.join(profileDirectory, SKILL_COPIES_FILE);
  const stagingRoot = path.join(profileDirectory, SKILL_STAGING_DIR);
  const warnings: Array<SkillSyncWarning> = [];

  yield* Effect.tryPromise({
    try: () =>
      withProfileSkillSyncLock(profileDirectory, async () => {
        await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
        let previousManifestRaw: string | undefined;
        let manifestReadable = false;
        try {
          previousManifestRaw = await NodeFSP.readFile(manifestPath, "utf8");
          manifestReadable = true;
        } catch (error) {
          const code =
            typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
          if (code !== "ENOENT") {
            warnings.push({
              message:
                "Antigravity skill copy record could not be read; preserving existing profile skills.",
              detail: { manifestPath, error },
            });
          }
          previousManifestRaw = undefined;
        }
        const decodedManifest = decodeSkillCopies(previousManifestRaw);
        if (manifestReadable && Option.isNone(decodedManifest)) {
          warnings.push({
            message:
              "Antigravity skill copy record was invalid; preserving existing profile skills.",
            detail: { manifestPath },
          });
        }
        const parsedManifest = Option.getOrElse(decodedManifest, () => emptySkillCopies);
        const workingManifest: Record<string, Record<string, string>> = {};
        for (const [key, value] of Object.entries(parsedManifest)) {
          workingManifest[key] = sanitizeRootManifest(value);
        }
        let lastWrittenManifestText =
          previousManifestRaw !== undefined && Option.isSome(decodedManifest)
            ? previousManifestRaw
            : undefined;
        let hasManagedEntries = false;

        const flushManifest = async () => {
          if (lastWrittenManifestText === undefined && !hasManagedEntries) return;
          const nextManifestText = encodeSkillCopies(workingManifest);
          if (nextManifestText === lastWrittenManifestText) return;
          await writeSkillCopiesManifestAtomically({
            profileDirectory,
            manifestPath,
            contents: nextManifestText,
            windows,
          });
          lastWrittenManifestText = nextManifestText;
        };

        try {
          for (const [index, rootKey] of SKILL_ROOT_KEYS.entries()) {
            const result = await syncAntigravitySkillRoot({
              path,
              srcDir: srcRoots[index]!,
              destDir: destRoots[index]!,
              stagingRoot,
              previousRoot: workingManifest[rootKey] ?? {},
              windows,
              warnings,
              onPreClaimEntry: async (entryName) => {
                workingManifest[rootKey] = {
                  ...workingManifest[rootKey],
                  [entryName]: "",
                };
                hasManagedEntries = true;
                await flushManifest();
              },
            });
            workingManifest[rootKey] = result.rootManifest;
            if (result.hasManagedEntries) hasManagedEntries = true;
          }
        } finally {
          try {
            await flushManifest();
          } finally {
            await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }),
    catch: (cause) => new AntigravitySkillSyncError({ target: manifestPath, cause }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Antigravity skill copy record could not be updated.", { error }),
    ),
  );
  for (const warning of warnings) {
    yield* Effect.logWarning(warning.message, warning.detail);
  }
});

/** Private GEMINI_HOME isolates credentials and hooks; link global rules and MCP configs from ~/.gemini, while user skills sync as local copies. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  if (input.platform === "win32") return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  for (const [link, target, type] of antigravityUserConfigFiles.map(
    (segments) =>
      [
        path.join(input.profileDirectory, ...segments),
        path.join(userGemini, ...segments),
        "file",
      ] as const,
  )) {
    yield* Effect.gen(function* () {
      // The harness creates these folders itself, and mkdir fails on a dangling link.
      if (!(yield* fs.exists(target))) {
        const linked = yield* fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (linked) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.map((value): string | undefined => path.resolve(path.dirname(link), value)),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder or file is the harness's placeholder from a launch without the link
        // (the CLI writes a 0-byte mcp_config.json). rmdir refuses a non-empty folder.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: async () => {
              const info = await NodeFSP.lstat(link);
              if (info.isFile() && info.size === 0) return NodeFSP.unlink(link);
              return NodeFSP.rmdir(link);
            },
            catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
          }).pipe(
            Effect.as(undefined),
            Effect.mapError(() => error),
          ),
        ),
      );
      if (existing === target) return;
      if (existing !== undefined) {
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link, type),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
          link,
          target,
          error,
        }),
      ),
    );
  }
});

const RuleCopiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRuleCopies = Schema.decodeUnknownOption(RuleCopiesJson);
const encodeRuleCopies = Schema.encodeSync(RuleCopiesJson);

/** Copies refresh each launch; the recorded copy keeps a file the profile owns or edited untouched. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = yield* readOptional(manifestPath);
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    for (const segments of antigravityUserConfigFiles) {
      const key = segments.join("/");
      const link = path.join(input.profileDirectory, ...segments);
      const target = path.join(input.userHome, ".gemini", ...segments);
      yield* Effect.gen(function* () {
        const current = yield* readOptional(link);
        if (current !== undefined && current !== "" && current !== copies[key]) {
          delete copies[key];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined) yield* fs.remove(link);
          delete copies[key];
          return;
        }
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.writeFileString(link, source);
        copies[key] = source;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity user configuration is not copied into the profile.", {
            link,
            target,
            error,
          }),
        ),
      );
    }
    yield* fs
      .writeFileString(manifestPath, encodeRuleCopies(copies))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
        ),
      );
  },
);

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
  readonly syncUserSkills?: boolean;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(
      platform,
      input.baseEnv ?? process.env,
      yield* HostProcess.HomeDirectory,
    );
  const runtimeExecutablePath =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));
  const helperExecutable =
    platform === "win32" ? runtimeExecutablePath.replaceAll("\\", "/") : runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(platform === "win32" ? ";" : ":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The CCode runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.baseEnv ?? process.env);
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
  };
  const environment = antigravityEnvironment(profile, input.baseEnv ?? process.env, auth);
  yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(helperExecutable, ["-e", browserHelperSource, "--", browserPreflightUrl], {
        env: environment,
        extendEnv: false,
        shell: false,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (
      Number(exitCode) !== 0 ||
      stdout.bytes !== 0 ||
      stdout.truncated ||
      stderr.truncated ||
      stderr.text !== `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"\n`
    ) {
      return yield* authSupportError("Antigravity browser suppression could not be verified.");
    }
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
    }),
    Effect.mapError((error) =>
      error._tag === "AcpTransportError"
        ? error
        : authSupportError("Antigravity browser suppression could not be verified."),
    ),
  );

  for (const directory of [geminiHome, acpDirectory]) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory could not be created."),
        ),
      );
    if (platform !== "win32") {
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("The Antigravity profile directory permissions could not be set."),
          ),
        );
    }
  }
  yield* fs
    .writeFileString(path.join(acpDirectory, "settings.json"), antigravityProfileSettings(auth))
    .pipe(
      Effect.mapError(() =>
        authSupportError("The Antigravity profile settings could not be written."),
      ),
    );
  if (input.syncUserSkills !== false) {
    yield* syncAntigravityUserSkills({ profileDirectory: geminiHome, userHome, platform });
  }
  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });
  if (platform === "win32") {
    yield* copyAntigravityUserConfigFiles({ profileDirectory: geminiHome, userHome });
  }
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly logFile?: string | undefined;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
      ...(input.logFile === undefined ? [] : ["--log-file", input.logFile]),
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv ?? process.env,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
    ),
    extendEnv: false,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleLine = Effect.fn("antigravityAuthSupport.handleStdoutLine")(function* (
    line: Uint8Array,
  ) {
    if (!authPrefixBytes.every((byte, index) => line[index] === byte)) return [line];
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    const request = yield* parseAntigravityAuthorizationUrl(
      message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length),
    );
    if (!input.onAuthorizationUrl) {
      return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
    }
    yield* input.onAuthorizationUrl(request.authorizationUrl);
    return [];
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const finishLine = () => {
        const line = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          Effect.fn("antigravityAuthSupport.splitStdoutLines")(function* (chunk: Uint8Array) {
            const lines: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.subarray(offset, end);
              if (pendingBytes + part.byteLength > maxStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              if (newline !== -1) lines.push(finishLine());
              offset = end;
            }
            return lines;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => (pendingBytes > 0 ? Stream.succeed(finishLine()) : Stream.empty)),
        ),
        Stream.mapEffect(handleLine),
        Stream.flatMap(Stream.fromIterable),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}
