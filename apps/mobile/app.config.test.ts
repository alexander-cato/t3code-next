// @effect-diagnostics nodeBuiltinImport:off - Runs the installed Expo autolinker without Gradle.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";
import mobilePackage from "./package.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        "APP_VARIANT",
        "T3CODE_IOS_BUNDLE_IDENTIFIER",
        "T3CODE_IOS_APPLE_TEAM_ID",
        "T3CODE_CLERK_IOS_RELYING_PARTY",
        "T3CODE_OIDC_ISSUER",
        "T3CODE_OIDC_MOBILE_CLIENT_ID",
      ].flatMap((name) => {
        const value = process.env[name];
        return value === undefined ? [] : [[name, value]];
      }),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("links Observe and its Android dependencies as Gradle projects", () => {
  const projectRoot = new URL("./", import.meta.url);
  const resolve = NodeModule.createRequire(import.meta.url).resolve;
  const autolinking = resolve("expo-modules-autolinking/package.json", {
    paths: [resolve("expo/package.json")],
  });
  const cli = new URL("./bin/expo-modules-autolinking.js", NodeURL.pathToFileURL(autolinking));
  const { configuration, modules } = JSON.parse(
    NodeChildProcess.execFileSync(
      process.execPath,
      [NodeURL.fileURLToPath(cli), "resolve", "--platform", "android", "--json"],
      { cwd: projectRoot, encoding: "utf8" },
    ),
  ) as {
    configuration: { buildFromSource: string[] };
    modules: Array<{ projects: Array<{ name: string; publication?: unknown }> }>;
  };

  const sourcePatterns = configuration.buildFromSource.map(
    (pattern) => new RegExp(`^(?:${pattern})$`),
  );
  const projects = new Map(
    modules.flatMap(({ projects }) => projects.map((project) => [project.name, project])),
  );
  for (const name of [
    "expo-observe",
    "expo-app-metrics",
    "expo-eas-client",
    "expo-updates-interface",
  ]) {
    const project = projects.get(name);
    expect(project, name).toBeDefined();
    expect(
      !project?.publication || sourcePatterns.some((pattern) => pattern.test(name)),
      name,
    ).toBe(true);
  }
  expect(configuration.buildFromSource).toEqual(
    expect.arrayContaining(mobilePackage.expo.autolinking.buildFromSource),
  );
});

it("embeds OIDC for the mobile client without Clerk's native sign-in configuration", async () => {
  vi.stubEnv("T3CODE_OIDC_ISSUER", "https://accounts.example.test/realms/connect");
  vi.stubEnv("T3CODE_OIDC_MOBILE_CLIENT_ID", "t3-mobile");
  const config = await loadConfig("production");
  expect(config.extra?.oidc).toEqual({
    issuer: "https://accounts.example.test/realms/connect",
    clientId: "t3-mobile",
  });
  expect(config.ios?.associatedDomains).not.toContain("webcredentials:clerk.t3.codes");
  expect(
    config.plugins?.map((plugin) => (typeof plugin === "string" ? plugin : plugin[0])),
  ).not.toContain("@clerk/expo");
});

it("builds native Clerk and ActivityKit capabilities for a separately signed iOS app", async () => {
  vi.stubEnv("T3CODE_IOS_BUNDLE_IDENTIFIER", "org.example.fork");
  vi.stubEnv("T3CODE_IOS_APPLE_TEAM_ID", "EXAMPLETEAM");
  vi.stubEnv("T3CODE_CLERK_IOS_RELYING_PARTY", "clerk.fork.example.test");

  const config = await loadConfig("production");
  expect(config.ios).toMatchObject({
    appleTeamId: "EXAMPLETEAM",
    bundleIdentifier: "org.example.fork",
    entitlements: { "keychain-access-groups": ["$(AppIdentifierPrefix)org.example.fork"] },
  });
  expect(config.ios?.associatedDomains).toContain("webcredentials:clerk.fork.example.test");
  expect(config.plugins).toContainEqual([
    "expo-widgets",
    expect.objectContaining({
      bundleIdentifier: "org.example.fork.widgets",
      groupIdentifier: "group.org.example.fork",
      enablePushNotifications: true,
    }),
  ]);
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});
