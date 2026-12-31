// oxlint-disable effecttsgo/node-builtin-import -- The fake hashes what it receives as CCloud does, apart from the code under test.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

/**
 * CCloud's Sandbox API 1.0 in memory, behind `fetch`. It follows CCloud's API document, not the
 * client's code, so the two meet only on the wire.
 */

interface FakeJob {
  readonly key: string;
  readonly request: string;
  readonly digest: string;
  state: string;
  reason: string | null;
  exitCode: number | null;
  verified: boolean;
  log: Buffer;
  cancelRequested: boolean;
  cleanedUp: boolean;
  acked: boolean;
}

interface SubmitBody {
  readonly source: {
    readonly files: ReadonlyArray<readonly [string, string, number, string]>;
    readonly untracked: { readonly included: ReadonlyArray<string> };
  };
  readonly template: string;
  readonly command: ReadonlyArray<string>;
}

const FINAL = new Set(["passed", "failed", "timed_out", "cancelled", "no_result", "not_started"]);
const sha256 = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const resources = { cpus: 4, memory_mib: 4096, disk_mib: 15360, processes: 2048 };
const limits = { queue_seconds: 7200, install_seconds: 3600, run_seconds: 1800 };

const describe = (job: FakeJob) => {
  const ended = FINAL.has(job.state);
  return {
    key: job.key,
    state: job.state,
    step: job.state === "running" ? "run" : null,
    reason: job.reason,
    queue_position: job.state === "queued" ? 1 : null,
    granted: { template: "node", resources, limits, network: { install_hosts: [], hosts: [] } },
    source: { digest: job.digest },
    verified_digest: job.verified && job.state !== "queued" ? job.digest : null,
    created_at: 1_798_000_000,
    started_at: job.state === "queued" ? null : 1_798_000_010,
    ended_at: ended ? 1_798_000_060 : null,
    cancel_requested_at: job.cancelRequested ? 1_798_000_050 : null,
    exit_code: job.exitCode,
    log: { size: job.log.length, cut: false },
    artifacts: [],
    artifacts_missing: [],
    artifacts_skipped: [],
    cleanup: ended ? (job.cleanedUp ? "confirmed" : "pending") : "none",
    preview: null,
    event: ended && job.cleanedUp ? { id: `${job.key}:ended` } : null,
    acked: job.acked,
  };
};

export const make = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<string>();
  const contents = new Map<string, Buffer>();
  const jobs = new Map<string, FakeJob>();
  const expired = new Set<string>();
  const state = { loseNextSubmitReply: false, tokenAccepted: true };

  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Sandbox-Api": "1.0", "content-type": "application/json" },
    });
  const refuse = (status: number, code: string, details: object = {}) =>
    answer(status, { error: { code, message: `Refused: ${code}.`, details } });

  const upload = (body: Buffer) => {
    let at = 0;
    let stored = 0;
    while (at < body.length) {
      const end = body.indexOf(10, at);
      const [hash = "", size = ""] = body.subarray(at, end).toString("latin1").split(" ");
      const bytes = body.subarray(end + 1, end + 1 + Number(size));
      if (sha256(bytes) !== hash) return refuse(400, "invalid");
      contents.set(hash, bytes);
      stored += 1;
      at = end + 1 + Number(size);
    }
    return answer(200, { stored });
  };

  const submit = (key: string, request: string) => {
    const known = jobs.get(key);
    if (known !== undefined) {
      return known.request === request ? answer(200, describe(known)) : refuse(409, "key_conflict");
    }
    const { source } = JSON.parse(request) as SubmitBody;
    const missing = [...new Set(source.files.map(([, , , hash]) => hash))].filter(
      (hash) => !contents.has(hash),
    );
    if (missing.length > 0) return refuse(422, "files_missing", { missing });
    const job: FakeJob = {
      key,
      request,
      digest: sha256(
        source.files
          .toSorted(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
          .map(([path, mode, size, hash]) => `${mode} ${hash} ${size} ${path}\n`)
          .join(""),
      ),
      state: "queued",
      reason: null,
      exitCode: null,
      verified: true,
      log: Buffer.alloc(0),
      cancelRequested: false,
      cleanedUp: false,
      acked: false,
    };
    jobs.set(key, job);
    return answer(201, describe(job));
  };

  const handle = async (request: Request): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url);
    if (!state.tokenAccepted || request.headers.get("authorization") !== "Bearer project-token") {
      Queue.offerUnsafe(calls, "unauthorized");
      return refuse(401, "unauthorized");
    }
    const path = decodeURIComponent(pathname.replace("/v1/projects/app", ""));
    if (path === "") {
      return answer(200, {
        project: "app",
        templates: { node: { resources, limits } },
        maximum: { resources, limits },
        scan_allow: [],
      });
    }
    const body = Buffer.from(await request.arrayBuffer());
    if (path === "/files") return upload(body);
    const [, , key = "", action = ""] = path.split("/");
    if (request.method === "PUT") {
      const reply = submit(key, body.toString("utf8"));
      if (reply.ok && state.loseNextSubmitReply) {
        state.loseNextSubmitReply = false;
        Queue.offerUnsafe(calls, "submit reply lost");
        throw new TypeError("terminated");
      }
      if (reply.ok) Queue.offerUnsafe(calls, "submitted");
      return reply;
    }
    if (expired.has(key)) {
      Queue.offerUnsafe(calls, "asked after expiry");
      return refuse(410, "gone");
    }
    const job = jobs.get(key);
    if (job === undefined) {
      Queue.offerUnsafe(calls, "unknown");
      return refuse(404, "unknown");
    }
    if (action === "ack") {
      job.acked = true;
      Queue.offerUnsafe(calls, "acknowledged");
    }
    if (action === "cancel") job.cancelRequested = true;
    if (action === "log") {
      const offset = Number(searchParams.get("offset"));
      const data = job.log.subarray(offset, offset + Number(searchParams.get("max_bytes")));
      const next = offset + data.length;
      const last = next === job.log.length && FINAL.has(job.state) ? "end" : "more";
      const lines = [
        ...(data.length === 0
          ? []
          : [{ type: "data", offset, step: "run", data: data.toString("base64") }]),
        { type: last, offset: next },
      ];
      return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
        headers: { "Sandbox-Api": "1.0" },
      });
    }
    return answer(200, describe(job));
  };

  return {
    state,
    jobs,
    contents,
    expired,
    /** Waits for the next call of note; submits, lost replies, unknown jobs, refusals and acknowledgements. */
    nextCall: Queue.take(calls),
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      handle(new Request(input, init))) as typeof globalThis.fetch,
  };
});
