const { execFileSync } = require("node:child_process");

function migrations(files, source) {
  const entries = new Map();
  for (const file of files) {
    if (file.endsWith(".test.ts")) continue;
    const match = /^(\d+)_(.+)\.ts$/.exec(file);
    if (!match) continue;
    const id = Number(match[1]);
    const previous = entries.get(id);
    if (previous) throw new Error(`${source} uses migration ID ${id} twice: ${previous}, ${file}`);
    entries.set(id, file);
  }
  return entries;
}

function checkMigrationCollisions(forkFiles, upstreamFiles) {
  const fork = migrations(forkFiles, "Fork");
  const upstream = migrations(upstreamFiles, "Upstream");
  const collisions = [];
  for (const [id, upstreamFile] of upstream) {
    const forkFile = fork.get(id);
    if (forkFile && forkFile !== upstreamFile) {
      collisions.push(`ID ${id}: fork ${forkFile}, upstream ${upstreamFile}`);
    }
  }
  if (collisions.length) {
    throw new Error(
      `SQLite migration IDs collide:\n${collisions.join("\n")}\nResolve the migration histories before merging.`,
    );
  }
}

if (require.main === module) {
  const directory = "apps/server/src/persistence/Migrations";
  const readTree = (ref) =>
    execFileSync("git", ["ls-tree", "--name-only", `${ref}:${directory}`], {
      encoding: "utf8",
    }).split("\n");
  try {
    checkMigrationCollisions(readTree("HEAD"), readTree("FETCH_HEAD"));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkMigrationCollisions };
