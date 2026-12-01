import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  cloudAuthProvider,
  hasCloudPublicConfig,
  resolveOidcClientConfig,
} from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });

  describe("browser origins", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
      vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    });

    it.each(["https://example.com", "https://nightly.app.example.com:443"])(
      "enables production auth on the configured root and subdomains: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(true);
      },
    );

    it.each(["http://localhost:3773", "https://machine.example.ts.net"])(
      "disables production auth on private browser origins: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each(["http://app.example.com:443", "https://app.example.com:3773"])(
      "rejects unsupported schemes and ports even on the configured domain: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each(["https://notexample.com", "https://example.com.evil.test"])(
      "rejects domain lookalikes: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each([
      ["https://tenant.clerk.accounts.dev", true],
      ["https://other.clerk.accounts.dev", false],
    ])("keeps a provider hostname scoped to its own instance: %s", (origin, expected) => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("tenant.clerk.accounts.dev$")}`);
      vi.stubGlobal("window", { location: new URL(origin) });

      expect(hasCloudPublicConfig()).toBe(expected);
    });

    it("keeps production keys available in the Electron auth shell", () => {
      vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudPublicConfig()).toBe(true);
    });
  });
});

describe("OIDC accounts", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
  });

  it("replaces Clerk once any OIDC setting is present, even an incomplete one", () => {
    expect(cloudAuthProvider()).toBe("clerk");
    vi.stubEnv("VITE_T3CODE_OIDC_DESKTOP_CLIENT_ID", "desktop");
    vi.stubGlobal("window", {
      location: new URL("https://app.example.com"),
      isSecureContext: true,
    });

    expect(cloudAuthProvider()).toBe("oidc");
    expect(resolveOidcClientConfig()).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("picks the client registered for the running surface", () => {
    vi.stubEnv("VITE_T3CODE_OIDC_ISSUER", "https://id.example.test");
    vi.stubEnv("VITE_T3CODE_OIDC_WEB_CLIENT_ID", "web");
    vi.stubEnv("VITE_T3CODE_OIDC_DESKTOP_CLIENT_ID", "desktop");

    vi.stubGlobal("window", {
      location: new URL("https://app.example.com"),
      isSecureContext: true,
    });
    expect(resolveOidcClientConfig()).toEqual({
      issuer: "https://id.example.test",
      clientId: "web",
    });
    expect(hasCloudPublicConfig()).toBe(true);

    vi.stubGlobal("window", { location: new URL("t3code://app"), desktopBridge: {} });
    expect(resolveOidcClientConfig()?.clientId).toBe("desktop");
    expect(hasCloudPublicConfig()).toBe(true);
  });

  it("stays off on insecure browser origins, where PKCE has no WebCrypto", () => {
    vi.stubEnv("VITE_T3CODE_OIDC_ISSUER", "https://id.example.test");
    vi.stubEnv("VITE_T3CODE_OIDC_WEB_CLIENT_ID", "web");
    vi.stubGlobal("window", {
      location: new URL("http://192.168.1.2:3773"),
      isSecureContext: false,
    });

    expect(hasCloudPublicConfig()).toBe(false);
  });
});
