import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ProviderAuthController } from "../provider/ProviderAuthService.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { TextGenerationError } from "@t3tools/contracts/git";

const driver = ProviderDriverKind.make("codex");
const personalId = ProviderInstanceId.make("codex_personal");
const workId = ProviderInstanceId.make("codex_work");

const makeAdapter = (instanceId: ProviderInstanceId): ProviderAdapter.ProviderAdapter["Service"] =>
  ({
    instanceId,
    driver,
    getCapabilities: () => Effect.die("capabilities are not used by this registry test"),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are not used by this registry test"),
  }) as ProviderAdapter.ProviderAdapter["Service"];

const makeInstance = (
  instanceId: ProviderInstanceId,
  orchestrationAdapter: ProviderAdapter.ProviderAdapter["Service"],
  version: string | null = null,
  refreshedVersion = version,
): ProviderInstance => ({
  instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: `codex:test:${instanceId}`,
  },
  displayName: String(instanceId),
  enabled: true,
  snapshot: {
    getSnapshot: Effect.succeed({ version }),
    refresh: Effect.succeed({ version: refreshedVersion }),
  } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
});

const personalAdapter = makeAdapter(personalId);
const workAdapter = makeAdapter(workId);
const instances = [
  makeInstance(personalId, personalAdapter),
  makeInstance(workId, workAdapter),
] as const;
const layerRegistry = ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
  Layer.provide(ModelManifest.layerTest),
);

const providerInstanceRegistryLayer = (
  list: ReadonlyArray<ProviderInstance>,
): Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> =>
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(list.find((instance) => instance.instanceId === id)),
    listInstances: Effect.succeed(list),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  });

it.effect("uses a small model on the selected account without retrying failed predictions", () =>
  Effect.gen(function* () {
    const selected: Array<{ readonly instanceId: ProviderInstanceId; readonly model: string }> = [];
    const instance: ProviderInstance = {
      ...instances[1],
      driverKind: ProviderDriverKind.make("opencode"),
      snapshot: {
        ...instances[1].snapshot,
        getSnapshot: Effect.map(instances[1].snapshot.getSnapshot, (snapshot) => ({
          ...snapshot,
          models: ["other/flash", "chosen/large", "chosen/mini"].map((slug) => ({
            slug,
            name: slug,
            capabilities: null,
            isCustom: false,
          })),
        })),
      },
      textGeneration: {
        ...instances[1].textGeneration,
        predictNextPrompt: ({ modelSelection }) =>
          Effect.gen(function* () {
            selected.push(modelSelection);
            if (selected.length === 1) {
              return yield* new TextGenerationError({
                operation: "predictNextPrompt",
                detail: "Temporary generation failure.",
              });
            }
            return "Run the tests.";
          }),
      },
    };
    const registry = yield* Effect.service(ProviderAdapterRegistry.ProviderAdapterRegistryV2).pipe(
      Effect.provide(
        layerRegistry.pipe(Layer.provide(providerInstanceRegistryLayer([instances[0], instance]))),
      ),
    );
    const predict = registry.predictNextPrompt!;
    const input = {
      cwd: "/workspace",
      userText: "Implement the change",
      assistantText: "Implemented it.",
      modelSelection: { instanceId: workId, model: "chosen/large" },
    };
    assert.equal(yield* predict(input), "");
    assert.equal(selected.length, 1);
    assert.equal(yield* predict(input), "Run the tests.");
    assert.deepEqual(selected, [
      { instanceId: workId, model: "chosen/mini" },
      { instanceId: workId, model: "chosen/mini" },
    ]);
    assert.equal(
      yield* predict({ ...input, modelSelection: { instanceId: workId, model: "unknown/large" } }),
      "",
    );
  }),
);

const openOn = Effect.fn("openOn")(function* (instance: ProviderInstance) {
  const registry = yield* Effect.service(ProviderAdapterRegistry.ProviderAdapterRegistryV2).pipe(
    Effect.provide(layerRegistry.pipe(Layer.provide(providerInstanceRegistryLayer([instance])))),
  );
  return yield* (yield* registry.get(instance.instanceId))
    .openSession({
      threadId: ThreadId.make("gated-thread"),
      providerSessionId: ProviderSessionId.make("gated-session"),
      modelSelection: { instanceId: instance.instanceId, model: "test-model" },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/workspace" },
    })
    .pipe(Effect.exit);
});

it.effect("refuses a session only when a fresh probe still rates the version broken", () =>
  Effect.gen(function* () {
    const opened = { ...personalAdapter, openSession: () => Effect.succeed({} as never) };
    const refused = yield* openOn(makeInstance(personalId, opened, "0.100.0"));
    assert.include(JSON.stringify(refused), "0.100.0 does not work with this CCode release");
    // Updated since the last probe.
    assert.isTrue(
      Exit.isSuccess(yield* openOn(makeInstance(personalId, opened, "0.100.0", "0.200.0"))),
    );
    // An adapter that rates the handshake version is not judged on the probe.
    const handshake = { ...opened, checksVersionAtHandshake: true };
    assert.isTrue(Exit.isSuccess(yield* openOn(makeInstance(personalId, handshake, "0.100.0"))));
  }),
);

it.effect(
  "blocks a new session while another instance changes their shared provider credentials",
  () =>
    Effect.gen(function* () {
      const unused = () => Effect.die("unused auth operation");
      const auth: ProviderAuthController = {
        credentialBinding: { owner: "provider", key: "shared-cli" },
        isChangingCredentials: Effect.succeed(false),
        start: unused,
        complete: unused,
        cancel: unused,
        logout: unused,
        subscribe: () => Stream.empty,
      };
      const related = [
        { ...instances[0], auth },
        { ...instances[1], auth: { ...auth, isChangingCredentials: Effect.succeed(true) } },
      ];
      const registry = yield* Effect.service(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ).pipe(
        Effect.provide(layerRegistry.pipe(Layer.provide(providerInstanceRegistryLayer(related)))),
      );
      const adapter = yield* registry.get(personalId);
      const error = yield* adapter
        .openSession({
          threadId: ThreadId.make("new-thread"),
          providerSessionId: ProviderSessionId.make("new-session"),
          modelSelection: { instanceId: personalId, model: "test-model" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          },
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterOpenSessionError);
      assert.instanceOf(error.cause, ProviderSetupError);
    }),
);
