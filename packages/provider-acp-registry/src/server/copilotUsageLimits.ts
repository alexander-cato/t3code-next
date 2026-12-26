import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const QuotaSnapshot = Schema.Struct({
  isUnlimitedEntitlement: Schema.optional(Schema.Boolean),
  entitlementRequests: Schema.optional(Schema.Number),
  remainingPercentage: Schema.Number,
  resetDate: Schema.optional(Schema.String),
  hasQuota: Schema.optional(Schema.Boolean),
});

const CopilotQuota = Schema.Struct({
  quotaSnapshots: Schema.Record(Schema.String, QuotaSnapshot),
});

const QUOTA_REQUEST_ID = 1;
const AUTH_REQUEST_ID = 2;

const decodeQuotaResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ result: CopilotQuota })),
);
const decodeAuthResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({
        isAuthenticated: Schema.Boolean,
        host: Schema.optional(Schema.NullOr(Schema.String)),
        login: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
);
const decodeResponseId = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);

// Copilot also reports `completions`, which only editors use.
const QUOTA_WINDOWS = [
  { id: "premium_interactions", label: "Premium requests" },
  { id: "chat", label: "Chat" },
] as const;

function copilotQuotaToLimits({ quotaSnapshots }: typeof CopilotQuota.Type, checkedAt: string) {
  const windows = QUOTA_WINDOWS.flatMap(({ id, label }): ServerProviderUsageWindow[] => {
    const quota = quotaSnapshots[id];
    if (
      quota === undefined ||
      quota.isUnlimitedEntitlement ||
      quota.hasQuota === false ||
      quota.entitlementRequests === 0
    ) {
      return [];
    }
    const reset = Option.fromNullishOr(quota.resetDate).pipe(Option.flatMap(DateTime.make));
    return [
      {
        id,
        kind: "monthly",
        label,
        usedPercent: clampPercent(100 - quota.remainingPercentage),
        ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
      },
    ];
  });
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

function frame(id: number, method: string): string {
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params: {} });
  return `Content-Length: ${new TextEncoder().encode(body).byteLength}\r\n\r\n${body}`;
}

function takeFrames(
  pending: Uint8Array,
  chunk: Uint8Array,
): readonly [pending: Uint8Array, bodies: ReadonlyArray<string>] {
  let buffer = new Uint8Array(pending.byteLength + chunk.byteLength);
  buffer.set(pending);
  buffer.set(chunk, pending.byteLength);
  const bodies: string[] = [];
  while (true) {
    // One character per byte, so positions in the header are byte offsets.
    const head = String.fromCharCode(...buffer.subarray(0, 1024));
    const header = /^[^{]*?Content-Length: (\d+)[^{]*?\r\n\r\n/i.exec(head);
    if (header === null) break;
    const end = header[0].length + Number(header[1]);
    if (buffer.byteLength < end) break;
    bodies.push(new TextDecoder().decode(buffer.subarray(header[0].length, end)));
    buffer = buffer.slice(end);
  }
  return [buffer, bodies];
}

/**
 * Asks the instance's own Copilot CLI for its quota over the CLI's headless protocol, which
 * answers from the CLI's sign-in without opening a session.
 */
const requestCopilotQuota = Effect.fn("requestCopilotQuota")(function* (input: {
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { spawn } = yield* catalog.resolve(input.settings, input.cwd, input.environment);
  const environment = providerProbeEnvironment(spawn.env ?? input.environment);
  const command = yield* resolveSpawnCommand(
    spawn.command,
    [...spawn.args.filter((arg) => arg !== "--acp"), "--headless", "--stdio", "--no-auto-update"],
    { env: environment },
  );
  const requests = new TextEncoder().encode(
    frame(QUOTA_REQUEST_ID, "account.getQuota") + frame(AUTH_REQUEST_ID, "auth.getStatus"),
  );
  const child = yield* spawner.spawn(
    ChildProcess.make(command.command, command.args, {
      cwd: input.cwd,
      env: environment,
      shell: command.shell,
      // The CLI exits as soon as its input closes, before it has answered.
      stdin: Stream.concat(Stream.make(requests), Stream.never),
      stderr: "ignore",
      forceKillAfter: "1 second",
    }),
  );
  const responses = yield* child.stdout.pipe(
    Stream.mapAccum(() => new Uint8Array(), takeFrames),
    Stream.flatMap((body) =>
      Option.match(decodeResponseId(body), {
        onNone: () => Stream.empty,
        onSome: ({ id }) => Stream.make([id, body] as const),
      }),
    ),
    Stream.filter(([id]) => id === QUOTA_REQUEST_ID || id === AUTH_REQUEST_ID),
    Stream.take(2),
    Stream.runCollect,
  );
  const bodies = new Map(responses);
  return {
    quota: (yield* decodeQuotaResponse(bodies.get(QUOTA_REQUEST_ID))).result,
    auth: (yield* decodeAuthResponse(bodies.get(AUTH_REQUEST_ID))).result,
  };
}, Effect.scoped);

export const readCopilotUsageLimits = Effect.fn("readCopilotUsageLimits")(function* (
  input: Parameters<typeof requestCopilotQuota>[0],
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const digest = yield* Digest.Digest;
  return yield* requestCopilotQuota(input).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* ({ quota, auth: { login, host } }) {
        const limits = copilotQuotaToLimits(quota, checkedAt);
        if (!login) return limits;
        const credentialFingerprint = yield* digest.digestHex(
          Digest.sha256,
          new TextEncoder().encode(`copilot:${host ?? ""}:${login}`),
        );
        return { ...limits, credentialFingerprint };
      }),
    ),
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "GitHub Copilot could not read usage limits.",
      }),
    ),
  );
});
