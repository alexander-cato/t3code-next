import { TextGenerationError } from "@t3tools/contracts/git";
import * as NativeTerminalAuth from "@t3tools/provider-core/server/nativeTerminalAuth";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import { DevinSettings } from "../settings.ts";
import {
  DEVIN_DRIVER_KIND,
  type DevinAdapterDriverEnv,
  makeDevinAdapterDriver,
} from "./adapter.ts";
import {
  buildInitialDevinProviderSnapshot,
  checkDevinProviderStatus,
  devinSkillNames,
} from "./status.ts";
import { devinUsageReader } from "./usage.ts";
import { readDevinUsageLimits } from "./usageLimits.ts";

const decodeDevinSettings = Schema.decodeSync(DevinSettings);
// Devin updates through `devin update` or its installer (Homebrew, npm), not a CCode action.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DEVIN_DRIVER_KIND,
  packageName: null,
});

// See `supportsTextGeneration` in status.ts.
const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Devin does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type DevinDriverEnv =
  | DevinAdapterDriverEnv
  | Digest.Digest
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | ProviderHost.ProviderHost;

export const DevinDriver: ProviderDriver<
  DevinSettings,
  DevinDriverEnv,
  FileSystem.FileSystem | Path.Path
> = {
  driverKind: DEVIN_DRIVER_KIND,
  metadata: {
    displayName: "Devin",
    supportsMultipleInstances: true,
  },
  configSchema: DevinSettings,
  defaultConfig: (): DevinSettings => decodeDevinSettings({}),
  usage: devinUsageReader,
  create: Effect.fn("DevinDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* SecureRandom.SecureRandom;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DEVIN_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DEVIN_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies DevinSettings;
    const limitsContext = yield* Effect.context<
      Digest.Digest | FileSystem.FileSystem | HttpClient.HttpClient | Path.Path
    >();
    const checkUsageLimits = withUsageAccess(usageAccess, readDevinUsageLimits(processEnv)).pipe(
      Effect.provideContext(limitsContext),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<DevinSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialDevinProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkDevinProviderStatus(effectiveConfig, processEnv).pipe(
        Effect.filterOrElse(
          (draft) => draft.auth.status !== "authenticated",
          (draft) => Effect.map(checkUsageLimits, (usageLimits) => ({ ...draft, usageLimits })),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
      ),
      checkUsageLimits,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DEVIN_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the Devin provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeDevinAdapterDriver(
      snapshot.getSnapshot.pipe(Effect.map((current) => devinSkillNames(current.skills))),
    )
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DEVIN_DRIVER_KIND,
              instanceId,
              detail: "Failed to build the Devin orchestration adapter.",
              cause,
            }),
        ),
      );

    const auth = yield* NativeTerminalAuth.make({
      instanceId,
      enabled: enabled,
      credentialKey: "devin:native",
      command: effectiveConfig.binaryPath,
      cwd: yield* HostProcess.HomeDirectory,
      env: processEnv,
      methods: [{ id: "login", name: "Sign in with Devin", args: ["auth", "login"] }],
      refresh: snapshot.refresh,
    });
    return {
      instanceId,
      driverKind: DEVIN_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      ...(auth === undefined ? {} : { auth }),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
