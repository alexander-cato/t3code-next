import { JsDebuggerFrame, JsDebuggerVariable } from "@t3tools/contracts/jsDebugger";

/** The subset of a Chrome DevTools Protocol `Runtime.RemoteObject` the debugger reads. */
export interface CdpRemoteObject {
  readonly type: string;
  readonly subtype?: string;
  readonly className?: string;
  readonly value?: unknown;
  readonly unserializableValue?: string;
  readonly description?: string;
  readonly objectId?: string;
}

export interface CdpScope {
  readonly type: string;
  readonly object: CdpRemoteObject;
}

export interface CdpCallFrame {
  readonly callFrameId: string;
  readonly functionName: string;
  readonly url: string;
  readonly location: {
    readonly scriptId: string;
    readonly lineNumber: number;
    readonly columnNumber?: number;
  };
  readonly scopeChain: ReadonlyArray<CdpScope>;
}

export interface CdpPropertyDescriptor {
  readonly name: string;
  readonly value?: CdpRemoteObject;
}

const INSPECTOR_URL_PATTERN = /Debugger listening on (ws:\/\/\S+)/;

export function inspectorUrlFromLine(line: string): string | null {
  return INSPECTOR_URL_PATTERN.exec(line)?.[1] ?? null;
}

const INSPECTOR_NOISE = [
  /^Debugger listening on ws:\/\//,
  /^For help, see: https:\/\/nodejs\.org\//,
  /^Debugger attached\.$/,
  /^Waiting for the debugger to disconnect\.\.\.$/,
  /^Debugger ending on ws:\/\//,
];

/** Node prints its inspector handshake on stderr; the console shows only the script's own output. */
export function isInspectorNoise(line: string): boolean {
  const trimmed = line.trim();
  return INSPECTOR_NOISE.some((pattern) => pattern.test(trimmed));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** CommonJS scripts report a plain path and ES modules a file URL, so a breakpoint matches both. */
export function breakpointUrlRegex(absolutePath: string, fileUrl: string): string {
  return `^(?:${escapeRegExp(fileUrl)}|${escapeRegExp(absolutePath)})$`;
}

const MAX_VALUE_LENGTH = 200;

function truncate(value: string): string {
  return value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH - 1)}…` : value;
}

export function formatRemoteObject(object: CdpRemoteObject | undefined): string {
  if (object === undefined) return "undefined";
  if (object.unserializableValue !== undefined) return object.unserializableValue;
  switch (object.type) {
    case "undefined":
      return "undefined";
    case "string":
      return truncate(JSON.stringify(object.value));
    case "number":
    case "boolean":
    case "bigint":
      return String(object.value ?? object.description);
    case "object":
      if (object.subtype === "null") return "null";
      return truncate(object.description ?? object.className ?? "Object");
    default:
      return truncate(object.description ?? String(object.value));
  }
}

function remoteObjectType(object: CdpRemoteObject | undefined): string {
  if (object === undefined) return "undefined";
  return object.subtype ?? object.type;
}

const MAX_VARIABLES_PER_SCOPE = 100;

export function toVariables(
  properties: ReadonlyArray<CdpPropertyDescriptor>,
): ReadonlyArray<JsDebuggerVariable> {
  return properties.slice(0, MAX_VARIABLES_PER_SCOPE).map((property) => ({
    name: property.name,
    value: formatRemoteObject(property.value),
    type: remoteObjectType(property.value),
  }));
}

/** Global scope holds every builtin; listing it buries the variables a user is looking for. */
export function inspectableScopes(scopeChain: ReadonlyArray<CdpScope>): ReadonlyArray<CdpScope> {
  return scopeChain.filter((scope) => scope.type !== "global" && scope.object.objectId);
}

/** Newer inspectors leave `callFrame.url` empty; the script's URL comes from `Debugger.scriptParsed`. */
export function toFrame(
  callFrame: CdpCallFrame,
  scriptUrls: ReadonlyMap<string, string>,
  relativePathForUrl: (url: string) => string | null,
): JsDebuggerFrame {
  const url = callFrame.url || scriptUrls.get(callFrame.location.scriptId) || "";
  return {
    functionName: callFrame.functionName || "(anonymous)",
    relativePath: url ? relativePathForUrl(url) : null,
    url,
    line: callFrame.location.lineNumber + 1,
    column: (callFrame.location.columnNumber ?? 0) + 1,
  };
}

/** The script's file system path; Node reports CommonJS by path and ES modules by file URL. */
export function absolutePathForScriptUrl(url: string, separator: string): string | null {
  if (!url.startsWith("file://")) {
    return url.startsWith("/") || /^[A-Za-z]:[\\/]/.test(url) ? url : null;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
  if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
  return separator === "/" ? pathname : pathname.split("/").join(separator);
}

/** Workspace-relative path for an absolute script path, or null outside the workspace. */
export function workspaceRelativePath(
  workspaceRoot: string,
  absolutePath: string,
  separator: string,
): string | null {
  const root = workspaceRoot.endsWith(separator) ? workspaceRoot : `${workspaceRoot}${separator}`;
  if (!absolutePath.startsWith(root)) return null;
  const relative = absolutePath.slice(root.length);
  return relative.length === 0 ? null : relative.split(separator).join("/");
}
