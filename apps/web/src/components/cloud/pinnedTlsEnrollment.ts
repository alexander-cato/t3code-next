import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";

/**
 * A `connect-tls.json` entry for the desktop backend. The paths are placeholders: certificate and
 * key files stay on disk where the user provisioned them, and their contents never reach the UI.
 */
export function pinnedTlsEnrollmentTemplate(
  environment: Pick<RelayClientEnvironmentRecord, "environmentId" | "endpoint">,
): string {
  let origin = environment.endpoint.httpBaseUrl;
  try {
    origin = new URL(origin).origin;
  } catch {
    // Keep the relay's value so the user can see and correct it.
  }
  return JSON.stringify(
    {
      environments: {
        [environment.environmentId]: {
          origin,
          environmentCert: "/absolute/path/to/environment.pem",
          clientCert: "/absolute/path/to/device.pem",
          clientKey: "/absolute/path/to/device.key",
        },
      },
    },
    null,
    2,
  );
}
