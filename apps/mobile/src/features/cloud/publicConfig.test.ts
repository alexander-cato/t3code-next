import { describe, expect, it, vi } from "vite-plus/test";

import {
  cloudAuthProvider,
  resolveCloudPublicConfig,
  resolveOidcClientConfig,
} from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    expect(
      resolveCloudPublicConfig({
        clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
        relay: { url: "http://relay.example.test" },
      }),
    ).toEqual({
      clerk: {
        publishableKey: "pk_test_example",
        jwtTemplate: "t3-relay",
      },
      relay: {
        url: null,
      },
      oidc: {
        issuer: null,
        clientId: null,
      },
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });
});

describe("OIDC public config", () => {
  it("uses OIDC accounts whenever any OIDC setting is present", () => {
    const clerkOnly = resolveCloudPublicConfig({
      clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
    });
    expect(cloudAuthProvider(clerkOnly)).toBe("clerk");

    const partial = resolveCloudPublicConfig({
      clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
      oidc: { clientId: "mobile" },
    });
    expect(cloudAuthProvider(partial)).toBe("oidc");
    expect(resolveOidcClientConfig(partial)).toBeNull();

    const complete = resolveCloudPublicConfig({
      oidc: { issuer: "https://id.example.test", clientId: "mobile" },
    });
    expect(resolveOidcClientConfig(complete)).toEqual({
      issuer: "https://id.example.test",
      clientId: "mobile",
    });
    expect(
      resolveOidcClientConfig(
        resolveCloudPublicConfig({ oidc: { issuer: "http://id.example.test", clientId: "m" } }),
      ),
    ).toBeNull();
  });
});
