import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  hostedAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeHostedAppUrlConfig,
  makeRelayUrlConfig,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ T3CODE_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("rejects malformed or insecure hosted app URLs", () =>
  Effect.gen(function* () {
    for (const value of [
      "app.t3.codes",
      "http://app.t3.codes",
      "https://app.t3.codes/nested",
      "https://app.t3.codes?alias=true",
      "https://user:password@app.example.test",
    ]) {
      const result = yield* hostedAppUrlConfig.pipe(
        provideEnv({ T3CODE_HOSTED_APP_URL: value }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
  }),
);

it.effect("uses the packaged hosted app origin when no runtime override is set", () =>
  Effect.gen(function* () {
    const config = makeHostedAppUrlConfig("https://app.fork.example.test");
    assert.equal(yield* config.pipe(provideEnv({})), "https://app.fork.example.test");
    assert.equal(
      yield* config.pipe(provideEnv({ T3CODE_HOSTED_APP_URL: "http://127.0.0.1:34339" })),
      "http://127.0.0.1:34339",
    );
  }),
);

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("product opt-out disables relay tracing with either built-in or runtime credentials", () => {
  const fallback = {
    tracesUrl: "https://embedded.example.test/v1/traces",
    tracesDataset: "embedded-dataset",
    tracesToken: "embedded-token",
  };
  const env = {
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "false",
  };

  assert.equal(resolveRelayClientTracingConfig(env, fallback), null);
  assert.equal(
    resolveRelayClientTracingConfig(
      {
        ...env,
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://runtime.example.test/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "runtime-dataset",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "runtime-token",
      },
      fallback,
    ),
    null,
  );
});

it("ignores upstream build-time tracing and keeps complete runtime destinations", () => {
  const fallback = {
    tracesUrl: "https://api.axiom.co/v1/traces",
    tracesDataset: "t3-code-relay-traces-prod",
    tracesToken: "upstream-credential",
  };
  const enabled = { T3CODE_TELEMETRY_ENABLED: "true" };
  assert.isNull(resolveRelayClientTracingConfig(enabled, fallback));
  assert.isNull(
    resolveRelayClientTracingConfig(
      {
        ...enabled,
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://collector.example.test/v1/traces",
      },
      fallback,
    ),
  );
  assert.deepEqual(
    resolveRelayClientTracingConfig(
      {
        ...enabled,
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://api.axiom.co/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "t3-code-fork-relay-traces-prod",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "fork-token",
      },
      fallback,
    ),
    {
      tracesUrl: "https://api.axiom.co/v1/traces",
      tracesDataset: "t3-code-fork-relay-traces-prod",
      tracesToken: "fork-token",
    },
  );
});
