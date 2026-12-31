// oxlint-disable effecttsgo/node-builtin-import -- The digest covers tens of thousands of lines and is computed as they are written, and only Node's own client can set the Host header a preview needs.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { SandboxLimits, SandboxLogPage } from "@t3tools/contracts/sandboxJobs";

import { loadUndici } from "../outboundHttp.ts";
import * as SandboxApi from "./SandboxApi.ts";

// The wire format is CCloud's Sandbox API 1.x. Its document is the only copy of the contract, so
// nothing outside this file may depend on these shapes.

const VERSION_HEADER = "sandbox-api";
const SUPPORTED_MAJOR = "1.";
const REQUEST_TIMEOUT = Duration.seconds(30);
const TRANSFER_TIMEOUT = Duration.minutes(30);

const Limits = Schema.Struct({ run_seconds: Schema.Number });
const Resources = Schema.Struct({
  cpus: Schema.Number,
  memory_mib: Schema.Number,
  disk_mib: Schema.Number,
});
const Shape = Schema.Struct({ resources: Resources, limits: Limits });

const Project = Schema.Struct({
  templates: Schema.Record(Schema.String, Shape),
  maximum: Shape,
  scan_allow: Schema.optional(Schema.Array(Schema.String)),
});

const Link = Schema.Struct({ url: Schema.String });

const Job = Schema.Struct({
  state: Schema.String,
  step: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.NullOr(Schema.String),
  queue_position: Schema.NullOr(Schema.Number),
  granted: Schema.Struct({
    resources: Resources,
    limits: Limits,
  }),
  source: Schema.Struct({ digest: Schema.String }),
  verified_digest: Schema.NullOr(Schema.String),
  started_at: Schema.NullOr(Schema.Number),
  ended_at: Schema.NullOr(Schema.Number),
  exit_code: Schema.NullOr(Schema.Number),
  log: Schema.Struct({ size: Schema.Number, cut: Schema.Boolean }),
  artifacts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      path: Schema.String,
      size: Schema.Number,
      sha256: Schema.String,
    }),
  ),
  artifacts_missing: Schema.Array(Schema.String),
  artifacts_skipped: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  artifacts_skipped_more: Schema.optional(Schema.Number),
  cleanup: Schema.String,
  preview: Schema.NullOr(
    Schema.Struct({
      state: Schema.String,
      port: Schema.Number,
      expires_at: Schema.NullOr(Schema.Number),
    }),
  ),
  event: Schema.NullOr(Schema.Struct({ id: Schema.String })),
});

const Refusal = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.String,
      message: Schema.String,
      details: Schema.optional(
        Schema.Struct({
          missing: Schema.optional(Schema.Array(Schema.String)),
          files: Schema.optional(
            Schema.Array(
              Schema.Struct({ path: Schema.NullOr(Schema.String), sha256: Schema.String }),
            ),
          ),
        }),
      ),
    }),
  }),
);
type Refused = (typeof Refusal.Type)["error"];
const decodeRefusal = Schema.decodeEffect(Refusal);

const LogLine = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("data"),
      offset: Schema.Number,
      data: Schema.String,
    }),
    Schema.Struct({ type: Schema.Literal("gap"), offset: Schema.Number, bytes: Schema.Number }),
    Schema.Struct({ type: Schema.Literal("end"), offset: Schema.Number }),
    Schema.Struct({ type: Schema.Literal("more"), offset: Schema.Number }),
  ]),
);
const decodeLogLine = Schema.decodeEffect(LogLine);

const REFUSALS: Record<string, SandboxApi.SandboxApiError["reason"]> = {
  unknown: "unknown-job",
  gone: "gone",
  key_conflict: "conflict",
  needs_approval: "needs-approval",
  over_budget: "over-budget",
  not_possible: "not-possible",
  invalid: "not-possible",
  too_large: "not-possible",
  secret_found: "not-possible",
  not_open: "not-possible",
  unauthorized: "unauthorized",
  wrong_project: "unauthorized",
  queue_full: "busy",
  isolation_unavailable: "busy",
  paused: "busy",
  store_full: "busy",
  no_such_call: "not-possible",
  internal: "unreachable",
};

const STATES: Record<string, SandboxApi.RemoteSandboxJob["state"]> = {
  queued: "queued",
  running: "running",
  passed: "passed",
  failed: "failed",
  timed_out: "timed-out",
  out_of_memory: "out-of-memory",
  out_of_disk: "out-of-disk",
  cancelled: "cancelled",
  no_result: "no-result",
  not_started: "not-started",
};

const REASONS: Record<string, string> = {
  source_mismatch: "The files in the sandbox were not the ones sent, so the command did not run.",
  install_failed: "Installing the packages failed, so the command did not run.",
  install_timed_out: "Installing the packages took too long, so the command did not run.",
  install_out_of_memory: "Installing the packages ran out of memory, so the command did not run.",
  store_too_large: "The installed packages are too large for CCloud, so the command did not run.",
  worker_restarted: "The CCloud worker restarted during the job.",
  lost: "CCloud lost track of the job.",
  setup_failed: "CCloud could not set up the sandbox, or could not tell how the job ended.",
  stopped_by_machine:
    "CCloud stopped its sandbox machine to protect its other services. Submitting a new job is safe.",
  log_incomplete:
    "The command ended without an error, but CCloud could not keep all of its output.",
  queue_expired: "It waited in the queue for too long.",
  image_missing: "CCloud does not have this job's container image.",
  settings_changed: "CCloud's settings no longer allow what this job was granted.",
};

const failure = (reason: SandboxApi.SandboxApiError["reason"], message: string, cause?: unknown) =>
  new SandboxApi.SandboxApiError({
    reason,
    message,
    ...(cause === undefined ? {} : { cause }),
  });
const unreachable = (cause?: unknown) =>
  failure("unreachable", "CCloud's sandbox service did not answer.", cause);
const unreadable = (cause: unknown) =>
  failure("invalid-reply", "CCloud's sandbox service gave an answer CCode cannot read.", cause);

const fromUnix = (seconds: number | null) =>
  seconds === null || seconds === 0
    ? null
    : DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000));

const limitsOf = ({ resources, limits }: typeof Shape.Type): SandboxLimits => ({
  cpus: Math.max(1, Math.floor(resources.cpus)),
  memoryMiB: resources.memory_mib,
  diskMiB: resources.disk_mib,
  runMinutes: Math.max(1, Math.floor(limits.run_seconds / 60)),
});

const jobOf = (job: typeof Job.Type): SandboxApi.RemoteSandboxJob => {
  const known = STATES[job.state];
  // A pass or failure counts only for files CCloud read back in the sandbox and found unchanged.
  const unproven =
    (known === "passed" || known === "failed") && job.verified_digest !== job.source.digest;
  // A state this version does not know is no result, but until the job ended it is not final.
  const state = known ?? (job.ended_at === null ? "running" : "unknown");
  return {
    state: unproven ? "no-result" : state,
    queuePosition: job.queue_position,
    exitCode: unproven ? null : job.exit_code,
    reason: unproven
      ? "CCloud did not confirm which files the command ran on."
      : job.reason === null
        ? null
        : (REASONS[job.reason] ?? `CCloud gave the reason "${job.reason.slice(0, 80)}".`),
    cleanup: job.cleanup === "confirmed" || job.cleanup === "unconfirmed" ? job.cleanup : "pending",
    limits: limitsOf(job.granted),
    digest: job.source.digest,
    files: job.artifacts.map(({ id, path, size, sha256 }) => ({ id, path, bytes: size, sha256 })),
    missingFiles: [...job.artifacts_missing, ...job.artifacts_skipped.map(({ path }) => path)],
    missingFileCount:
      job.artifacts_missing.length +
      job.artifacts_skipped.length +
      (job.artifacts_skipped_more ?? 0),
    preview:
      job.preview === null
        ? null
        : {
            state:
              job.preview.state === "waiting" ||
              job.preview.state === "open" ||
              job.preview.state === "expired"
                ? job.preview.state
                : "closed",
            port: job.preview.port,
            expiresAt: fromUnix(job.preview.expires_at),
          },
    startedAt: fromUnix(job.started_at),
    endedAt: fromUnix(job.ended_at),
    logBytes: job.log.size,
    completionEvent: job.event?.id ?? null,
  };
};

/** Bytes at the end of `bytes` that begin a UTF-8 character the next page finishes. */
const splitCharacterBytes = (bytes: Uint8Array) => {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
};

/** `mode SP sha256 SP size SP path LF` for each file, sorted by the bytes of its path. */
export const sourceDigest = (files: SandboxApi.SandboxSubmission["files"]) => {
  const hash = NodeCrypto.createHash("sha256");
  const sorted = files.toSorted((left, right) =>
    Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
  );
  for (const { mode, sha256, size, path } of sorted) {
    hash.update(`${mode} ${sha256} ${size} ${path}\n`, "utf8");
  }
  return hash.digest("hex");
};

/** Uses the one-time link here, so it reaches neither a browser nor a client. */
const signInToPreview = (at: SandboxApi.SandboxConnection, address: URL) =>
  Effect.callback<string, SandboxApi.SandboxApiError>((resume) => {
    const service = new URL(at.url);
    const request = (service.protocol === "https:" ? NodeHttps : NodeHttp).request(
      {
        host: service.hostname.replace(/^\[|\]$/g, ""),
        port: service.port,
        path: `${address.pathname}${address.search}`,
        headers: { host: address.host },
        servername: address.hostname,
        ...(at.ca === null ? {} : { ca: at.ca }),
        timeout: Duration.toMillis(REQUEST_TIMEOUT),
      },
      (response) => {
        response.resume();
        const cookie = (response.headers["set-cookie"] ?? [])
          .map((header) => header.split(";", 1)[0]!)
          .join("; ");
        resume(
          (response.statusCode ?? 500) < 400 && cookie !== ""
            ? Effect.succeed(cookie)
            : Effect.fail(failure("not-possible", "CCloud did not open the preview.")),
        );
      },
    );
    request.on("timeout", () => request.destroy(new Error("The preview did not answer.")));
    request.on("error", (cause) => resume(Effect.fail(unreachable(cause))));
    request.end();
    return Effect.sync(() => request.destroy());
  });

const make = Effect.gen(function* () {
  const defaultClient = yield* HttpClient.HttpClient;
  /** One connection pool per pinned certificate authority. */
  const pinned = new Map<string, typeof globalThis.fetch>();
  const pinnedFetch = (ca: string) => {
    const known = pinned.get(ca);
    if (known !== undefined) return known;
    const undici = loadUndici();
    // Never through a proxy: the address is a forward on this machine or a private one.
    const dispatcher = new undici.Agent({ connect: { ca }, allowH2: false });
    const fetchPinned = ((input: string | URL, init?: RequestInit) =>
      undici.fetch(input, {
        ...(init as Parameters<typeof undici.fetch>[1]),
        dispatcher,
      })) as unknown as typeof globalThis.fetch;
    pinned.set(ca, fetchPinned);
    return fetchPinned;
  };

  const send = Effect.fnUntraced(function* (
    at: SandboxApi.SandboxConnection,
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Duration,
  ) {
    const response = yield* defaultClient
      .execute(HttpClientRequest.bearerToken(request, Redacted.value(at.token)))
      .pipe(
        // A redirect would carry the token to another address.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        at.ca === null
          ? (effect) => effect
          : Effect.provideService(FetchHttpClient.Fetch, pinnedFetch(at.ca)),
        Effect.timeout(timeout),
        Effect.mapError(unreachable),
      );
    // Whatever else answers on this address, such as a tunnel or proxy, says nothing about jobs.
    const version = response.headers[VERSION_HEADER];
    if (version === undefined) return yield* unreachable();
    if (!version.startsWith(SUPPORTED_MAJOR)) {
      // It answered, but what it did with the request cannot be told.
      return yield* failure(
        "invalid-reply",
        `CCloud's sandbox service speaks version ${version.slice(0, 20)}, which this CCode does not.`,
      );
    }
    return response;
  });

  const refusalOf = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
    const { error } = yield* response.text.pipe(
      Effect.mapError(unreachable),
      Effect.flatMap((text) => decodeRefusal(text).pipe(Effect.mapError(unreadable))),
    );
    return error;
  });

  const refused = Effect.fnUntraced(function* ({ code, message, details }: Refused) {
    // An upload names contents only by their hash.
    const paths =
      details?.files?.map(({ path, sha256 }) => path ?? `SHA-256 ${sha256}`).slice(0, 20) ?? [];
    return yield* failure(
      REFUSALS[code] ?? "invalid-reply",
      `${code === "isolation_unavailable" ? "CCloud's sandbox needs a repair. Nothing has run." : "CCloud:"} ${message.slice(0, 500)}${paths.length === 0 ? "" : ` (${paths.join(", ")})`}`,
    );
  });

  const url = (at: SandboxApi.SandboxConnection, path: string) =>
    `${at.url.replace(/\/+$/, "")}/projects/${encodeURIComponent(at.project)}${path}`;
  const jobPath = (key: string, rest = "") => `/jobs/${encodeURIComponent(key)}${rest}`;

  const call = Effect.fnUntraced(function* (
    at: SandboxApi.SandboxConnection,
    request: HttpClientRequest.HttpClientRequest,
    timeout = REQUEST_TIMEOUT,
  ) {
    const response = yield* send(at, request, timeout);
    return response.status >= 200 && response.status < 300
      ? response
      : yield* refused(yield* refusalOf(response));
  });

  const json = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
    const decode = Schema.decodeUnknownEffect(schema);
    return (response: HttpClientResponse.HttpClientResponse) =>
      response.json.pipe(
        Effect.mapError(unreadable),
        Effect.flatMap((body) => decode(body).pipe(Effect.mapError(unreadable))),
      );
  };
  const post = (at: SandboxApi.SandboxConnection, path: string, body: unknown) =>
    HttpClientRequest.post(url(at, path)).pipe(HttpClientRequest.bodyJsonUnsafe(body));

  return SandboxApi.SandboxApi.of({
    digest: sourceDigest,
    project: Effect.fn("SandboxApi.project")(function* (at) {
      const project = yield* call(at, HttpClientRequest.get(url(at, ""))).pipe(
        Effect.flatMap(json(Project)),
      );
      return {
        templates: Object.entries(project.templates).map(([name, shape]) => ({
          name,
          limits: limitsOf(shape),
        })),
        maximum: limitsOf(project.maximum),
        scanAllow: project.scan_allow ?? [],
      };
    }),
    upload: Effect.fn("SandboxApi.upload")(function* (at, contents) {
      const body = Buffer.concat(
        contents.flatMap(({ sha256, bytes }) => [
          Buffer.from(`${sha256} ${bytes.length}\n`, "latin1"),
          bytes,
        ]),
      );
      yield* call(
        at,
        HttpClientRequest.post(url(at, "/files")).pipe(
          HttpClientRequest.bodyUint8Array(body, "application/octet-stream"),
        ),
        TRANSFER_TIMEOUT,
      );
    }),
    submit: Effect.fn("SandboxApi.submit")(function* (at, submission) {
      const response = yield* send(
        at,
        HttpClientRequest.put(url(at, jobPath(submission.key))).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            source: {
              commit: submission.baseCommit,
              edited: submission.edited,
              files: submission.files.map(({ path, mode, size, sha256 }) => [
                path,
                mode,
                size,
                sha256,
              ]),
              untracked: { included: submission.newFiles, left_out: submission.leftOutNew },
              left_out: submission.leftOut,
            },
            template: submission.template,
            image: submission.image,
            command: ["bash", "-c", submission.command],
            dir: submission.dir,
            install: submission.install,
            resources: {
              cpus: submission.limits.cpus,
              memory_mib: submission.limits.memoryMiB,
              disk_mib: submission.limits.diskMiB,
            },
            limits: { run_seconds: submission.limits.runMinutes * 60 },
            artifacts: submission.outputs,
            preview:
              submission.previewPort === null
                ? null
                : {
                    port: submission.previewPort,
                    seconds: Math.min(submission.limits.runMinutes * 60, 1800),
                  },
          }),
        ),
        TRANSFER_TIMEOUT,
      );
      if (response.status === 200 || response.status === 201) {
        return { job: jobOf(yield* json(Job)(response)) };
      }
      const refusal = yield* refusalOf(response);
      return refusal.code === "files_missing"
        ? { job: null, missing: refusal.details?.missing ?? [] }
        : yield* refused(refusal);
    }),
    status: Effect.fn("SandboxApi.status")(function* (at, key) {
      return jobOf(
        yield* call(at, HttpClientRequest.get(url(at, jobPath(key)))).pipe(
          Effect.flatMap(json(Job)),
        ),
      );
    }),
    cancel: Effect.fn("SandboxApi.cancel")(function* (at, key) {
      yield* call(at, post(at, jobPath(key, "/cancel"), {}));
    }),
    acknowledge: Effect.fn("SandboxApi.acknowledge")(function* (at, key, event) {
      yield* call(at, post(at, jobPath(key, "/ack"), { event }));
    }),
    log: Effect.fn("SandboxApi.log")(function* (at, key, offset, maxBytes) {
      const response = yield* call(
        at,
        HttpClientRequest.get(
          url(at, jobPath(key, `/log?offset=${offset}&follow=0&max_bytes=${maxBytes}`)),
        ),
      );
      const chunks: Uint8Array[] = [];
      let size = 0;
      let next = offset;
      let cut = false;
      let ended = false;
      let gapNext = false;
      // Reading stops at the page's size, which also closes the connection.
      yield* response.stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) => line.trim() !== ""),
        Stream.mapEffect((line) => decodeLogLine(line)),
        Stream.takeUntil((line) => {
          if (line.type === "data") {
            const data = Buffer.from(line.data, "base64").subarray(0, maxBytes - size);
            chunks.push(data);
            size += data.length;
            next = line.offset + data.length;
          } else if (line.type === "gap") {
            // One page never spans a gap, so its text is what the job wrote in one piece.
            if (size > 0) {
              gapNext = true;
              return true;
            }
            cut = true;
            next = line.offset + line.bytes;
          } else {
            ended = line.type === "end";
            return true;
          }
          return size >= maxBytes;
        }),
        Stream.runDrain,
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError((cause) =>
          cause._tag === "SchemaError" ? unreadable(cause) : unreachable(cause),
        ),
      );
      const bytes = Buffer.concat(chunks);
      const held = ended || gapNext ? 0 : splitCharacterBytes(bytes);
      // A page read from the middle of the log can begin inside a character.
      let skipped = 0;
      while (skipped < 3 && next > bytes.length && (bytes[skipped]! & 0xc0) === 0x80) skipped++;
      return {
        text: bytes.subarray(skipped, Math.max(skipped, bytes.length - held)).toString("utf8"),
        offset: next - bytes.length,
        nextOffset: next - held,
        cut,
        ended,
      } satisfies SandboxLogPage;
    }),
    file: Effect.fn("SandboxApi.file")(function* (at, key, id) {
      const response = yield* call(
        at,
        HttpClientRequest.get(url(at, jobPath(key, `/artifacts/${encodeURIComponent(id)}`))),
        TRANSFER_TIMEOUT,
      );
      return new Uint8Array(
        yield* response.arrayBuffer.pipe(
          Effect.timeout(TRANSFER_TIMEOUT),
          Effect.mapError(unreachable),
        ),
      );
    }),
    previewAccess: Effect.fn("SandboxApi.previewAccess")(function* (at, key) {
      const link = yield* call(at, post(at, jobPath(key, "/preview/sign-in"), {})).pipe(
        Effect.flatMap(json(Link)),
      );
      const address = yield* Effect.try({ try: () => new URL(link.url), catch: unreadable });
      // The preview shares the service's port, so a link elsewhere is not one of its own.
      if (address.protocol !== new URL(at.url).protocol || address.port !== new URL(at.url).port) {
        return yield* unreadable("The preview link points to another address.");
      }
      const cookie = yield* signInToPreview(at, address);
      return { origin: address.origin, cookie };
    }),
    closePreview: Effect.fn("SandboxApi.closePreview")(function* (at, key) {
      yield* call(at, HttpClientRequest.delete(url(at, jobPath(key, "/preview"))));
    }),
  });
});

export const layer = Layer.effect(SandboxApi.SandboxApi, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
