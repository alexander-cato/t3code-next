// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv, resolveForkConnectBuildEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("strips copied upstream telemetry values while retaining fork-owned collectors", () => {
    const repoRoot = makeTemporaryDirectory();
    const env = loadRepoEnv({
      baseEnv: {
        T3CODE_RELAY_URL: "https://relay.t3.codes",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://api.axiom.co/v1/traces",
        VITE_RELAY_OTLP_TRACES_DATASET: "t3-code-relay-traces-prod",
        VITE_RELAY_OTLP_TRACES_TOKEN: "upstream-credential",
        EXPO_PUBLIC_OTLP_TRACES_URL: "https://api.axiom.co/v1/traces",
        T3CODE_MOBILE_OTLP_TRACES_DATASET: "my-fork-mobile-traces",
        EXPO_PUBLIC_OTLP_TRACES_TOKEN: "fork-ingest-token",
      },
      repoRoot,
    });
    expect(env).toMatchObject({
      VITE_T3CODE_RELAY_URL: "https://relay.t3.codes",
      T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "",
      VITE_RELAY_OTLP_TRACES_URL: "",
      VITE_RELAY_OTLP_TRACES_DATASET: "",
      VITE_RELAY_OTLP_TRACES_TOKEN: "",
      EXPO_PUBLIC_OTLP_TRACES_URL: "https://api.axiom.co/v1/traces",
      EXPO_PUBLIC_OTLP_TRACES_DATASET: "my-fork-mobile-traces",
      T3CODE_MOBILE_OTLP_TRACES_TOKEN: "fork-ingest-token",
    });
  });

  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
          T3CODE_HOSTED_APP_URL: "https://app.ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
      T3CODE_HOSTED_APP_URL: "https://app.ci.example.test",
      VITE_HOSTED_APP_URL: "https://app.ci.example.test",
    });
  });
});

it("leaves a mobile build with the production Connect config isolated from upstream diagnostics and OTA", () => {
  const config = JSON.parse(
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "--input-type=module",
        "--eval",
        `import config from "./apps/mobile/app.config.ts";
console.log(JSON.stringify({ extra: config.extra, updates: config.updates }));`,
      ],
      {
        cwd: new URL("../../", import.meta.url),
        encoding: "utf8",
        env: {
          T3CODE_RELAY_URL: "https://relay.t3.codes",
          T3CODE_MOBILE_OBSERVE_URL: "https://relay.t3.codes/v1/mobile/observe",
          T3CODE_MOBILE_EAS_PROJECT_ID: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
          T3CODE_MOBILE_OTLP_TRACES_URL: "https://api.axiom.co/v1/traces",
          T3CODE_MOBILE_OTLP_TRACES_DATASET: "t3-code-relay-traces-prod",
          T3CODE_MOBILE_OTLP_TRACES_TOKEN: "upstream-credential",
        },
      },
    ),
  );
  expect(config).toMatchObject({
    extra: {
      relay: { url: "https://relay.t3.codes" },
      eas: { observe: { endpointUrl: "https://observe.invalid" } },
      observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    },
    updates: { enabled: false },
  });
  expect(config.updates.url).toBeUndefined();
});

it("uses the complete fork account and endpoint profile or preserves the legacy build profile", () => {
  const legacy = {
    T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_existing",
    T3CODE_CLERK_JWT_TEMPLATE: "existing-relay",
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "existing-oauth",
    T3CODE_RELAY_URL: "https://existing.example.test",
  };
  const fork = {
    T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_fork",
    T3CODE_CLERK_JWT_TEMPLATE: "fork-relay",
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "fork-oauth",
    T3CODE_RELAY_URL: "https://relay.fork.example.test",
    T3CODE_HOSTED_APP_URL: "https://app.fork.example.test",
  };
  expect(resolveForkConnectBuildEnv({}, legacy)).toEqual(legacy);
  expect(resolveForkConnectBuildEnv(fork, legacy)).toEqual(fork);
  expect(() =>
    resolveForkConnectBuildEnv({ T3CODE_RELAY_URL: fork.T3CODE_RELAY_URL }, legacy),
  ).toThrow("T3CODE_CLERK_PUBLISHABLE_KEY");
  expect(() =>
    resolveForkConnectBuildEnv({ ...fork, T3CODE_HOSTED_APP_URL: "https://bad.test/path" }, legacy),
  ).toThrow("T3CODE_HOSTED_APP_URL must be an HTTPS origin");
  const oidc = {
    T3CODE_OIDC_ISSUER: "https://accounts.fork.example.test/realms/connect",
    T3CODE_OIDC_WEB_CLIENT_ID: "web",
    T3CODE_OIDC_DESKTOP_CLIENT_ID: "desktop",
    T3CODE_OIDC_CLI_CLIENT_ID: "cli",
    T3CODE_RELAY_URL: fork.T3CODE_RELAY_URL,
    T3CODE_HOSTED_APP_URL: fork.T3CODE_HOSTED_APP_URL,
  };
  expect(resolveForkConnectBuildEnv(oidc, legacy)).toEqual(oidc);
  expect(() => resolveForkConnectBuildEnv({ ...fork, ...oidc }, legacy)).toThrow(
    "Configure one Connect identity provider",
  );
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
