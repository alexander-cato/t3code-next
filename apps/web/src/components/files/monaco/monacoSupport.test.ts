import { describe, expect, it } from "vite-plus/test";

import {
  importCandidatePaths,
  monacoNlsLocale,
  normalizeBreakpointLines,
  problemCounts,
  relativeImportSpecifiers,
  sortProblems,
  workspaceModelPath,
  type Problem,
} from "./monacoSupport";

describe("monacoNlsLocale", () => {
  it("maps app locales to Monaco's catalogs", () => {
    expect(monacoNlsLocale("de")).toBe("de");
    expect(monacoNlsLocale("pt-BR")).toBe("pt-br");
    expect(monacoNlsLocale("zh")).toBe("zh-cn");
    expect(monacoNlsLocale("zh-Hant-TW")).toBe("zh-tw");
    expect(monacoNlsLocale("ja-JP")).toBe("ja");
  });

  it("keeps English where Monaco has no catalog", () => {
    expect(monacoNlsLocale("en")).toBeNull();
    expect(monacoNlsLocale("sv")).toBeNull();
    expect(monacoNlsLocale("pt-PT")).toBeNull();
    expect(monacoNlsLocale(undefined)).toBeNull();
  });
});

describe("relativeImportSpecifiers", () => {
  it("collects relative imports, re-exports, requires and dynamic imports", () => {
    const source = [
      'import { a } from "./a";',
      "import type { B } from '../types/b.js';",
      'import "./side-effect";',
      'export * from "./reexported";',
      'const c = require("./c.cjs");',
      'const d = await import("./d");',
      'import React from "react";',
      'import { a as again } from "./a";',
    ].join("\n");
    expect(relativeImportSpecifiers(source)).toEqual([
      "./a",
      "../types/b.js",
      "./side-effect",
      "./reexported",
      "./c.cjs",
      "./d",
    ]);
  });
});

describe("importCandidatePaths", () => {
  it("tries script extensions, then index files", () => {
    const candidates = importCandidatePaths("src/app/main.ts", "../lib/util");
    expect(candidates?.slice(0, 3)).toEqual([
      "src/lib/util.ts",
      "src/lib/util.tsx",
      "src/lib/util.d.ts",
    ]);
    expect(candidates).toContain("src/lib/util/index.ts");
  });

  it("maps a compiled extension back to its TypeScript source", () => {
    expect(importCandidatePaths("main.ts", "./a.js")).toEqual(["a.js", "a.ts", "a.tsx"]);
    expect(importCandidatePaths("src/main.ts", "./data.json")).toEqual(["src/data.json"]);
  });

  it("refuses imports that climb out of the workspace", () => {
    expect(importCandidatePaths("main.ts", "../outside")).toBeNull();
  });
});

describe("workspaceModelPath", () => {
  it("keeps environments and Windows folders apart under one root", () => {
    expect(workspaceModelPath("env 1", "/Users/me/app/", "src/a.ts")).toBe(
      "/env%201/Users/me/app/src/a.ts",
    );
    expect(workspaceModelPath("env", "C:\\work\\app", "a.ts")).toBe("/env/C:/work/app/a.ts");
  });
});

describe("problems", () => {
  const problem = (severity: Problem["severity"], line: number): Problem => ({
    severity,
    message: `${severity} ${line}`,
    source: "ts",
    code: null,
    line,
    column: 1,
  });

  it("lists errors first, then by line", () => {
    const sorted = sortProblems([problem("warning", 1), problem("error", 9), problem("error", 2)]);
    expect(sorted.map((entry) => entry.message)).toEqual(["error 2", "error 9", "warning 1"]);
    expect(problemCounts(sorted)).toEqual({ errors: 2, warnings: 1 });
  });
});

describe("normalizeBreakpointLines", () => {
  it("dedupes and sorts lines and drops invalid ones", () => {
    expect(normalizeBreakpointLines([7, 3, 7, 0, 1.5])).toEqual([3, 7]);
  });
});
