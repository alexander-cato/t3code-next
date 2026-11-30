const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { checkMigrationCollisions } = require("./check-migration-collisions.cjs");

test("accepts shared migrations and distinct fork or upstream IDs", () => {
  checkMigrationCollisions(
    ["001_Shared.ts", "001_Shared.test.ts", "1000_ForkOnly.ts"],
    ["001_Shared.ts", "002_UpstreamOnly.ts"],
  );
});

test("rejects fork and upstream claiming the same migration ID with different names", () => {
  assert.throws(
    () => checkMigrationCollisions(["012_Fork.ts"], ["012_Upstream.ts"]),
    /ID 12: fork 012_Fork\.ts, upstream 012_Upstream\.ts/,
  );
});

test("rejects duplicate IDs already brought into a merged tree", () => {
  assert.throws(
    () => checkMigrationCollisions(["012_Fork.ts", "012_Upstream.ts"], ["012_Upstream.ts"]),
    /Fork uses migration ID 12 twice/,
  );
});

test("accepts the repository's migration directory with co-located tests", () => {
  const files = readdirSync(resolve(__dirname, "../../apps/server/src/persistence/Migrations"));
  checkMigrationCollisions(files, files);
});
