// @effect-diagnostics nodeBuiltinImport:off - runs before `vp i`, so only Node built-ins exist.
// t3.json scripts run in the user's login shell, which may not have Vite+ installed. Prefer the
// worktree's pinned copy, then a global `vp`, then the catalog version through npx.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = NodePath.dirname(import.meta.dirname);

export function resolveVp(env: NodeJS.ProcessEnv = process.env): {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
} {
  const localBin = NodePath.join(root, "node_modules", ".bin");
  if (["vp", "vp.cmd"].some((name) => NodeFS.existsSync(NodePath.join(localBin, name)))) {
    // On PATH too, so tools that start `vp` themselves (the dev runner) find the same copy.
    return {
      command: "vp",
      env: { ...env, PATH: `${localBin}${NodePath.delimiter}${env.PATH ?? ""}` },
    };
  }
  const global = NodeChildProcess.spawnSync("vp --version", { shell: true, stdio: "ignore", env });
  if (global.status === 0) return { command: "vp", env };
  const workspace = NodeFS.readFileSync(NodePath.join(root, "pnpm-workspace.yaml"), "utf8");
  const version = /^\s*vite-plus:\s*["']?([^\s"'#]+)/m.exec(workspace)?.[1];
  if (!version) throw new Error("pnpm-workspace.yaml has no vite-plus catalog version.");
  return { command: `npx --yes --package vite-plus@${version} vp`, env };
}

if (import.meta.main) {
  const { command, env } = resolveVp();
  const args = process.argv.slice(2).map((arg) => JSON.stringify(arg));
  const child = NodeChildProcess.spawn([command, ...args].join(" "), {
    env,
    shell: true,
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
