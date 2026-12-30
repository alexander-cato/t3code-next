import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  type ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";

import * as ServerConfig from "../config.ts";
import type { SandboxConnection } from "./SandboxApi.ts";

const FILE_NAME = "sandboxes.json";

/**
 * Written by whoever runs this server and CCloud, not by a client: it names credentials files and
 * how much agents may use without asking.
 */
const SandboxesFile = Schema.fromJsonString(
  Schema.Struct({
    url: TrimmedNonEmptyString,
    /** The service's CA certificate, when it does not use a public one. */
    caFile: Schema.optional(TrimmedNonEmptyString),
    projects: Schema.Record(
      Schema.String,
      Schema.Struct({
        /** The project's name at CCloud. */
        project: TrimmedNonEmptyString,
        /** A file that holds only the project's token. */
        tokenFile: TrimmedNonEmptyString,
        /** Minutes of run time agents may ask for in any 24 hours before the user is asked. */
        automaticMinutesPerDay: Schema.optional(NonNegativeInt),
      }),
    ),
  }),
);
const decode = Schema.decodeEffect(SandboxesFile);

export class SandboxConnectionError extends Schema.TaggedError<SandboxConnectionError>()(
  "SandboxConnectionError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return `CCloud sandboxes are set up wrong on this machine: ${FILE_NAME} or its token file cannot be used.`;
  }
}

export interface ProjectSandboxes {
  readonly connection: SandboxConnection;
  readonly automaticMinutesPerDay: number;
}

export class SandboxConnections extends Context.Service<
  SandboxConnections,
  {
    /** Read on every use, so a rotated token needs no restart. None: not set up here. */
    readonly forProject: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<ProjectSandboxes>, SandboxConnectionError>;
  }
>()("t3/sandbox/SandboxConnections") {}

/** A bearer token crosses the network in the clear unless the address is this machine or HTTPS. */
const isPrivateAddress = (url: string) => {
  const { protocol, hostname, username, password } = new URL(url);
  if (username !== "" || password !== "") return false;
  return (
    protocol === "https:" ||
    (protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(hostname))
  );
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const forProject: SandboxConnections["Service"]["forProject"] = Effect.fn(
    "SandboxConnections.forProject",
  )(
    function* (projectId) {
      const raw = yield* fileSystem.readFileString(path.join(stateDir, FILE_NAME)).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
      );
      if (Option.isNone(raw)) return Option.none();
      const { url, caFile, projects } = yield* decode(raw.value);
      const entry = projects[projectId];
      if (entry === undefined) return Option.none();
      if (
        !(yield* Effect.try({
          try: () => isPrivateAddress(url),
          catch: () => "The address is not a URL.",
        }))
      ) {
        return yield* Effect.fail("The address must be HTTPS or on this machine.");
      }
      const token = (yield* fileSystem.readFileString(
        path.resolve(stateDir, entry.tokenFile),
      )).trim();
      if (token === "") return yield* Effect.fail("The token file is empty.");
      const ca =
        caFile === undefined
          ? null
          : yield* fileSystem.readFileString(path.resolve(stateDir, caFile));
      return Option.some({
        connection: { ca, url, project: entry.project, token: Redacted.make(token) },
        automaticMinutesPerDay: entry.automaticMinutesPerDay ?? 0,
      });
    },
    Effect.mapError((cause) => new SandboxConnectionError({ cause })),
  );

  return SandboxConnections.of({ forProject });
});

export const layer = Layer.effect(SandboxConnections, make);
