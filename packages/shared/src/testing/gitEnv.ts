import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
// oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
const inherited = unsetInheritedGitRepositoryEnv(process.env, process.platform);
for (const name of Object.keys(inherited)) {
  delete process.env[name];
}

// Hooks, URL rewrites and excludes in the developer's global or system config would reach every fixture.
// Git for Windows special-cases the literal "/dev/null", so it is safer there than `NUL` or `os.devNull`.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

// A contributor's global config may sign commits with a key that is locked or prompts, which fails
// or hangs every fixture commit. Environment config outranks the config files without editing them.
const unsigned = ["commit.gpgsign", "tag.gpgsign"];
const env = process.env;
const existing = Number(env.GIT_CONFIG_COUNT ?? "0");
env.GIT_CONFIG_COUNT = String(existing + unsigned.length);
unsigned.forEach((key, index) => {
  env[`GIT_CONFIG_KEY_${existing + index}`] = key;
  env[`GIT_CONFIG_VALUE_${existing + index}`] = "false";
});
