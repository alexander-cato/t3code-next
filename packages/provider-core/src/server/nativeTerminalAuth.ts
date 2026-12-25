import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

import * as ProviderAuthFlow from "./providerAuthFlow.ts";

export const run = Effect.fn("NativeTerminalAuth.run")(function* (options: {
  readonly adapter: PtyAdapter.PtyAdapter["Service"];
  readonly instanceId: ProviderInstanceId;
  readonly context: ProviderAuthFlow.ProviderAuthFlowContext;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail, cause });
  const exited = yield* Deferred.make<number>();
  const output = yield* Queue.sliding<string>(64);
  const child = yield* options.adapter
    .spawn({
      shell: options.command,
      args: [...options.args],
      cwd: options.cwd,
      env: options.env,
      cols: 80,
      rows: 24,
    })
    .pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not open the provider sign-in terminal.", cause),
      ),
    );
  let tail = "";
  const detachData = child.onData((data) => {
    // Read in the exit handler even when the rendering fiber has not caught up.
    tail = (tail + data).slice(-4_096);
    Queue.offerUnsafe(output, data.slice(-16_384));
  });
  const detachExit = child.onExit(({ exitCode }) => {
    Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      detachData();
      detachExit();
      try {
        child.kill();
      } catch {}
    }),
  );

  let transcript = "";
  let outputOffset = 0;
  const publish = () =>
    options.context.setInteraction(
      { type: "terminal", id: "terminal", output: transcript, outputOffset },
      (response) =>
        response.type === "terminal"
          ? Effect.try({
              try: () => {
                if (response.size) child.resize(response.size.cols, response.size.rows);
                if (response.data) child.write(PtyAdapter.ptyInput(response.data, response.binary));
              },
              catch: () =>
                failure("respond", "The provider sign-in terminal is no longer available."),
            })
          : Effect.void,
    );
  yield* publish();
  yield* Queue.take(output).pipe(
    Effect.flatMap((data) => {
      outputOffset += data.length;
      transcript = (transcript + data).slice(-16_384);
      return publish();
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  const exitCode = yield* Deferred.await(exited);
  return { exitCode, tail };
}, Effect.scoped);

export const make = Effect.fn("NativeTerminalAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly credentialKey: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly methods: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly args: ReadonlyArray<string>;
  }>;
  readonly refresh: Effect.Effect<ServerProvider>;
  readonly availability?: {
    readonly snapshot: Effect.Effect<ServerProvider>;
    readonly accepts: (snapshot: ServerProvider) => boolean;
  };
}) {
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  if (!options.enabled || Option.isNone(pty)) return undefined;
  const adapter = pty.value;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail, cause });

  const supportedMethods = options.methods.map(({ id, name }): ProviderAuthMethod => ({
    id,
    name,
    description: null,
    type: "terminal",
  }));
  const availability = options.availability;
  const methods = availability
    ? availability.snapshot.pipe(
        Effect.map((snapshot) => (availability.accepts(snapshot) ? supportedMethods : [])),
      )
    : Effect.succeed(supportedMethods);
  const flow = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods,
    authenticate: Effect.fn("NativeTerminalAuth.authenticate")(function* (methodId, context) {
      const method = options.methods.find((candidate) => candidate.id === methodId);
      if (method === undefined) {
        return yield* failure("start", "This sign-in method is unavailable.");
      }

      const { exitCode } = yield* run({
        adapter,
        instanceId: options.instanceId,
        context,
        command: options.command,
        args: method.args,
        cwd: options.cwd,
        env: options.env,
      });
      if (exitCode !== 0) {
        return yield* failure("start", "Provider sign-in did not complete. Start again.");
      }
      yield* context.verifying;
      const snapshot = yield* options.refresh;
      if (snapshot.auth.status === "unauthenticated") {
        return yield* failure("start", "The provider still reports that it is signed out.");
      }
    }),
    logout: Effect.fail(
      failure("logout", "Use the provider's own CLI to remove its saved credentials."),
    ),
  });
  return {
    ...flow,
    supportsLogout: false,
    subscribe: (ownerSessionId: string) => {
      const stream = flow.subscribe(ownerSessionId);
      return availability && flow.refreshMethods
        ? Stream.unwrap(flow.refreshMethods.pipe(Effect.as(stream)))
        : stream;
    },
    canAuthenticate: (snapshot: ServerProvider) =>
      snapshot.installed && (availability?.accepts(snapshot) ?? true),
  };
});
