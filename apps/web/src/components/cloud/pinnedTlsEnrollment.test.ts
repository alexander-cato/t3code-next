import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { pinnedTlsEnrollmentTemplate } from "./pinnedTlsEnrollment";

describe("pinnedTlsEnrollmentTemplate", () => {
  it("names the environment and its bare HTTPS origin, with placeholder file paths", () => {
    const template = JSON.parse(
      pinnedTlsEnrollmentTemplate({
        environmentId: EnvironmentId.make("env-pinned"),
        endpoint: {
          httpBaseUrl: "https://t3.example.com/",
          wsBaseUrl: "wss://t3.example.com/",
          providerKind: "cloudflare_tunnel",
        },
      }),
    );

    expect(template).toEqual({
      environments: {
        "env-pinned": {
          origin: "https://t3.example.com",
          environmentCert: "/absolute/path/to/environment.pem",
          clientCert: "/absolute/path/to/device.pem",
          clientKey: "/absolute/path/to/device.key",
        },
      },
    });
  });
});
