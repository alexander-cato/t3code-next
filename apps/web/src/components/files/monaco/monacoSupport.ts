/** Monaco ships these UI translations; the key is the file under `monaco-editor/nls/lang`. */
const MONACO_NLS_LOCALES = [
  "cs",
  "de",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "pl",
  "pt-br",
  "ru",
  "tr",
  "zh-cn",
  "zh-tw",
] as const;
export type MonacoNlsLocale = (typeof MONACO_NLS_LOCALES)[number];

/** Monaco's catalog for an app locale, or null to keep its built-in English. */
export function monacoNlsLocale(locale: string | undefined): MonacoNlsLocale | null {
  if (!locale) return null;
  const normalized = locale.toLowerCase().replaceAll("_", "-");
  if (/^zh-(hant|tw|hk|mo)\b/.test(normalized)) return "zh-tw";
  if (normalized.startsWith("zh")) return "zh-cn";
  if (normalized.startsWith("pt")) return normalized === "pt-pt" ? null : "pt-br";
  const language = normalized.split("-")[0] ?? "";
  return (MONACO_NLS_LOCALES as ReadonlyArray<string>).includes(language)
    ? (language as MonacoNlsLocale)
    : null;
}

const TS_LIKE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/i;

export function isTypeScriptLikePath(relativePath: string): boolean {
  return TS_LIKE_EXTENSION.test(relativePath);
}

const IMPORT_SPECIFIER =
  /(?:\bimport\s*(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s*)?|\bexport\s+(?:type\s+)?[\w*{}\s,$]*\s*from\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["'](\.{1,2}\/[^"'\n]+)["']/g;

/** Relative module specifiers a script imports; bare packages have no workspace file to load. */
export function relativeImportSpecifiers(source: string): ReadonlyArray<string> {
  const specifiers = new Set<string>();
  for (const match of source.matchAll(IMPORT_SPECIFIER)) {
    if (match[1]) specifiers.add(match[1]);
  }
  return [...specifiers];
}

function normalizeSegments(path: string): string | null {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const EXPLICIT_EXTENSION = /\.(?:[cm]?[jt]sx?|json)$/i;
// TypeScript's ESM convention imports `./a.js` for the source file `./a.ts`.
const COMPILED_TO_SOURCE: Readonly<Record<string, ReadonlyArray<string>>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Workspace files an import may name, most likely first; null when it leaves the workspace. */
export function importCandidatePaths(
  fromRelativePath: string,
  specifier: string,
): ReadonlyArray<string> | null {
  const directory = fromRelativePath.includes("/")
    ? fromRelativePath.slice(0, fromRelativePath.lastIndexOf("/"))
    : "";
  const target = normalizeSegments(directory ? `${directory}/${specifier}` : specifier);
  if (target === null || target === "") return null;
  const explicit = EXPLICIT_EXTENSION.exec(target)?.[0].toLowerCase();
  if (explicit) {
    const stem = target.slice(0, -explicit.length);
    return [target, ...(COMPILED_TO_SOURCE[explicit] ?? []).map((extension) => stem + extension)];
  }
  return [
    ...SCRIPT_EXTENSIONS.map((extension) => target + extension),
    ...SCRIPT_EXTENSIONS.map((extension) => `${target}/index${extension}`),
  ];
}

export function parentDirectory(relativePath: string): string {
  return relativePath.includes("/") ? relativePath.slice(0, relativePath.lastIndexOf("/")) : "";
}

/**
 * The model path for a workspace file. Relative imports resolve between models by path, so files
 * of one workspace share a root; the environment keeps two hosts with the same folder apart.
 */
export function workspaceModelPath(environmentId: string, cwd: string, relativePath: string) {
  const root = cwd.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
  return `/${encodeURIComponent(environmentId)}/${root}/${relativePath}`;
}

export type ProblemSeverity = "error" | "warning" | "info" | "hint";

export interface Problem {
  readonly severity: ProblemSeverity;
  readonly message: string;
  readonly source: string | null;
  readonly code: string | null;
  readonly line: number;
  readonly column: number;
}

const SEVERITY_ORDER: Readonly<Record<ProblemSeverity, number>> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3,
};

/** Errors first, then by position, as a problems list reads top to bottom. */
export function sortProblems(problems: ReadonlyArray<Problem>): ReadonlyArray<Problem> {
  return [...problems].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.line - b.line ||
      a.column - b.column,
  );
}

export function problemCounts(problems: ReadonlyArray<Problem>) {
  let errors = 0;
  let warnings = 0;
  for (const problem of problems) {
    if (problem.severity === "error") errors += 1;
    else if (problem.severity === "warning") warnings += 1;
  }
  return { errors, warnings };
}

/** Lines that still hold a breakpoint after edits moved them, deduplicated and ascending. */
export function normalizeBreakpointLines(lines: Iterable<number>): ReadonlyArray<number> {
  return [...new Set(lines)]
    .filter((line) => Number.isInteger(line) && line >= 1)
    .sort((a, b) => a - b);
}
