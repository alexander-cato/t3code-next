import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-sync-filesystem");

describe("t3code/no-sync-filesystem", () => {
  rule.invalid(
    "rejects renamed sync imports",
    `
    import { readFileSync as read } from "node:fs";
  `,
  );

  rule.invalid(
    "rejects renamed sync re-exports",
    `
    export { writeFileSync as write } from "fs";
  `,
  );

  rule.invalid(
    "rejects property access through a namespace alias",
    `
    import * as NodeFS from "node:fs";
    const fs = NodeFS;
    export const read = fs["readFileSync"];
  `,
  );

  rule.invalid(
    "rejects destructuring from require",
    `
    const { statSync: stat } = require("node:fs");
  `,
  );

  rule.invalid(
    "rejects sync access through dynamic imports",
    `
    (await import("node:fs")).default.statSync("/somewhere");
  `,
  );

  rule.invalid(
    "rejects sync access through getBuiltinModule",
    `
    process.getBuiltinModule("node:fs").statSync("/somewhere");
  `,
  );

  rule.valid(
    "allows async APIs and unrelated or shadowing objects",
    `
    import * as NodeFS from "node:fs";
    import * as NodeFSP from "node:fs/promises";
    export const read = NodeFS.readFile;
    export const readAsync = NodeFSP.readFile;
    export const call = (NodeFS: { statSync(): void }) => NodeFS.statSync();
  `,
  );
});
