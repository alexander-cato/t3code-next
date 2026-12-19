// oxlint-disable effecttsgo/node-builtin-import -- Trusted enrollment opens use O_NOFOLLOW and fstat on the same descriptor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export interface ConnectTlsEnrollment {
  readonly origin: string;
  readonly environmentCert: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

export function parseConnectTlsOrigin(input: string): URL {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    input.includes("?") ||
    input.includes("#")
  ) {
    throw new Error("The TLS tunnel endpoint must be a bare HTTPS origin.");
  }
  return url;
}

export async function readConnectTlsEnrollments(baseDir: string) {
  const entries = new Map<string, ConnectTlsEnrollment>();
  const path = NodePath.join(baseDir, "connect-tls.json");
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (file === null) return entries;
  await using manifest = file;
  const stats = await manifest.stat();
  // Windows manages file access through ACLs, not POSIX mode bits.
  const uid = process.getuid?.();
  if (!stats.isFile() || (uid !== undefined && (stats.uid !== uid || (stats.mode & 0o077) !== 0))) {
    throw new Error("The T3 Connect TLS enrollment file must be an owner-only regular file.");
  }

  const invalid = () => new Error("Invalid T3 Connect TLS enrollment file.");
  let value: unknown;
  try {
    value = JSON.parse(await manifest.readFile("utf8"));
  } catch {
    throw invalid();
  }
  if (typeof value !== "object" || value === null || !("environments" in value)) throw invalid();
  const { environments } = value;
  if (typeof environments !== "object" || environments === null || Array.isArray(environments)) {
    throw invalid();
  }
  const origins = new Set<string>();
  for (const [id, entry] of Object.entries(environments as Record<string, unknown>)) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("origin" in entry) ||
      !("environmentCert" in entry) ||
      !("clientCert" in entry) ||
      !("clientKey" in entry)
    )
      throw invalid();
    const { origin, environmentCert, clientCert, clientKey } = entry;
    if (
      id.trim() !== id ||
      id.length === 0 ||
      typeof origin !== "string" ||
      typeof environmentCert !== "string" ||
      !NodePath.isAbsolute(environmentCert) ||
      typeof clientCert !== "string" ||
      !NodePath.isAbsolute(clientCert) ||
      typeof clientKey !== "string" ||
      !NodePath.isAbsolute(clientKey)
    ) {
      throw invalid();
    }
    const canonicalOrigin = parseConnectTlsOrigin(origin).origin;
    if (origins.has(canonicalOrigin))
      throw new Error("Duplicate T3 Connect TLS enrollment origin.");
    origins.add(canonicalOrigin);
    entries.set(id, { origin: canonicalOrigin, environmentCert, clientCert, clientKey });
  }
  return entries;
}

export async function readConnectTlsEnrollment(baseDir: string, environmentId: string) {
  return (await readConnectTlsEnrollments(baseDir)).get(environmentId) ?? null;
}
