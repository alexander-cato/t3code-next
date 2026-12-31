import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type {
  SandboxCleanup,
  SandboxFile,
  SandboxJobState,
  SandboxLimits,
  SandboxLogPage,
  SandboxPreview,
} from "@t3tools/contracts/sandboxJobs";

import type { SandboxSourceFile } from "./SandboxSource.ts";

/** One CCode project's account at the CCloud sandbox service. */
export interface SandboxConnection {
  readonly url: string;
  readonly project: string;
  readonly token: Redacted.Redacted;
  /** The service's own certificate authority, which it is pinned to. */
  readonly ca: string | null;
}

/**
 * Why CCloud did not do what was asked. The three ways a lookup finds no job stay apart:
 * `unknown-job` never existed, `gone` did but expired, and `unreachable` says nothing about it.
 * `busy` stored nothing and may work later; the other refusals stand.
 */
export class SandboxApiError extends Schema.TaggedError<SandboxApiError>()("SandboxApiError", {
  reason: Schema.Literals([
    "unreachable",
    "unknown-job",
    "gone",
    "conflict",
    "needs-approval",
    "over-budget",
    "not-possible",
    "unauthorized",
    "busy",
    "invalid-reply",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface SandboxTemplate {
  readonly name: string;
  readonly limits: SandboxLimits;
}

export interface SandboxProject {
  readonly templates: ReadonlyArray<SandboxTemplate>;
  readonly maximum: SandboxLimits;
  /** Contents, by SHA-256, that a person checked and that are not secrets. */
  readonly scanAllow: ReadonlyArray<string>;
}

export interface SandboxSubmission {
  readonly key: string;
  readonly command: string;
  /** The folder in the source where the command runs. */
  readonly dir: string;
  readonly template: string;
  readonly image: string | null;
  readonly limits: SandboxLimits;
  readonly outputs: ReadonlyArray<string>;
  readonly previewPort: number | null;
  readonly install: boolean;
  readonly baseCommit: string;
  readonly edited: boolean;
  readonly newFiles: ReadonlyArray<string>;
  readonly leftOut: ReadonlyArray<string>;
  readonly leftOutNew: ReadonlyArray<string>;
  readonly files: ReadonlyArray<Omit<SandboxSourceFile, "oid" | "loose">>;
}

/** A job as CCloud last described it, in CCode's words. */
export interface RemoteSandboxJob {
  readonly state: Exclude<SandboxJobState, "saving">;
  readonly queuePosition: number | null;
  readonly exitCode: number | null;
  readonly reason: string | null;
  readonly cleanup: SandboxCleanup;
  readonly limits: SandboxLimits;
  readonly digest: string;
  readonly files: ReadonlyArray<SandboxFile>;
  readonly missingFiles: ReadonlyArray<string>;
  /** With those CCloud only counted. */
  readonly missingFileCount: number;
  readonly preview: SandboxPreview | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly logBytes: number;
  /** Present once the job ended and its clean-up was tried; acknowledged after the chat has the result. */
  readonly completionEvent: string | null;
}

/** How to reach a preview's own address through the service's. */
export interface SandboxPreviewAccess {
  readonly origin: string;
  readonly cookie: string;
}

type Call<A> = Effect.Effect<A, SandboxApiError>;

/**
 * CCloud's sandbox service. Its wire format is defined once, in CCloud's own API document; only
 * the implementation of this port knows it.
 */
export class SandboxApi extends Context.Service<
  SandboxApi,
  {
    readonly project: (at: SandboxConnection) => Call<SandboxProject>;
    /** The digest CCloud checks again just before the command runs. */
    readonly digest: (files: SandboxSubmission["files"]) => string;
    readonly upload: (
      at: SandboxConnection,
      contents: ReadonlyArray<{ readonly sha256: string; readonly bytes: Uint8Array }>,
    ) => Call<void>;
    /** The same key and content return the same job. Contents CCloud lacks are named instead. */
    readonly submit: (
      at: SandboxConnection,
      submission: SandboxSubmission,
    ) => Call<
      | { readonly job: RemoteSandboxJob }
      | { readonly job: null; readonly missing: ReadonlyArray<string> }
    >;
    readonly status: (at: SandboxConnection, key: string) => Call<RemoteSandboxJob>;
    readonly cancel: (at: SandboxConnection, key: string) => Call<void>;
    /** CCode has saved the message for this completion. It never means the user read it. */
    readonly acknowledge: (at: SandboxConnection, key: string, event: string) => Call<void>;
    readonly log: (
      at: SandboxConnection,
      key: string,
      offset: number,
      maxBytes: number,
    ) => Call<SandboxLogPage>;
    readonly file: (at: SandboxConnection, key: string, id: string) => Call<Uint8Array>;
    /** Signs in to the preview. The answer is a credential and stays in this process. */
    readonly previewAccess: (at: SandboxConnection, key: string) => Call<SandboxPreviewAccess>;
    readonly closePreview: (at: SandboxConnection, key: string) => Call<void>;
  }
>()("t3/sandbox/SandboxApi") {}
