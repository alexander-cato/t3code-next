import { assert, it } from "@effect/vitest";

import rootPackage from "../package.json" with { type: "json" };
import { resolveInstallVp } from "./vp.ts";

it("installs with the pinned pnpm when no global vp exists", () => {
  const command = resolveInstallVp({ ...process.env, PATH: "", Path: "" });
  assert.include(command, `--package ${rootPackage.packageManager} `);
});
