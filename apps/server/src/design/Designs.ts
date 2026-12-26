import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectService from "../project/ProjectService.ts";
import { applyDesignChanges } from "./designLayers.ts";
import {
  type Design,
  type DesignCreateInput,
  type DesignDeleteInput,
  type DesignDeleteResult,
  DesignError,
  DesignId,
  DesignLayer,
  type DesignLibrary,
  type DesignUpdateInput,
  DESIGNS_PER_PROJECT_MAX,
} from "@t3tools/contracts/design";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

export class Designs extends Context.Service<
  Designs,
  {
    readonly subscribeLibrary: (projectId: ProjectId) => Stream.Stream<DesignLibrary, DesignError>;
    readonly subscribe: (designId: DesignId) => Stream.Stream<Design, DesignError>;
    readonly library: (projectId: ProjectId) => Effect.Effect<DesignLibrary, DesignError>;
    readonly read: (designId: DesignId) => Effect.Effect<Design, DesignError>;
    readonly create: (input: DesignCreateInput) => Effect.Effect<Design, DesignError>;
    readonly update: (input: DesignUpdateInput) => Effect.Effect<Design, DesignError>;
    readonly delete: (input: DesignDeleteInput) => Effect.Effect<DesignDeleteResult, DesignError>;
  }
>()("t3/design/Designs") {}

const decodeLayers = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(DesignLayer)));
const encodeLayers = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(DesignLayer)));

const storageError = (operation: string, designId?: DesignId) => (cause: unknown) =>
  new DesignError({
    message: `Could not ${operation}.`,
    ...(designId === undefined ? {} : { designId }),
    cause,
  });

interface DesignRow {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly layersJson: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  // Every open design and library rereads after any change; there are few open at once.
  const revision = yield* SubscriptionRef.make(0);
  const changed = SubscriptionRef.update(revision, (value) => value + 1);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const requireProject = Effect.fn("Designs.requireProject")(function* (projectId: ProjectId) {
    const shell = yield* projects
      .getShell(projectId)
      .pipe(Effect.mapError(storageError("read the project")));
    if (Option.isNone(shell)) return yield* new DesignError({ message: "Project not found." });
  });

  const fromRow = Effect.fn("Designs.fromRow")(function* (row: DesignRow) {
    const designId = DesignId.make(row.id);
    const layers = yield* decodeLayers(row.layersJson).pipe(
      Effect.mapError(storageError("read the design's layers", designId)),
    );
    return {
      id: designId,
      projectId: ProjectId.make(row.projectId),
      name: row.name,
      layers,
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    } satisfies Design;
  });

  const read = Effect.fn("Designs.read")(function* (designId: DesignId) {
    const rows = yield* sql<DesignRow>`
      SELECT design_id AS "id", project_id AS "projectId", name AS "name",
        layers_json AS "layersJson", revision AS "revision",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM designs WHERE design_id = ${designId}`.pipe(
      Effect.mapError(storageError("read the design", designId)),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new DesignError({ message: "Design not found.", designId });
    }
    return yield* fromRow(row);
  });

  const library = Effect.fn("Designs.library")(function* (projectId: ProjectId) {
    const rows = yield* sql<DesignRow>`
      SELECT design_id AS "id", project_id AS "projectId", name AS "name",
        layers_json AS "layersJson", revision AS "revision",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM designs WHERE project_id = ${projectId}
      ORDER BY updated_at DESC, rowid DESC`.pipe(
      Effect.mapError(storageError("read the project's designs")),
    );
    const designs = yield* Effect.forEach(rows, fromRow);
    return {
      projectId,
      designs: designs.map(({ layers, createdAt: _createdAt, ...summary }) => ({
        ...summary,
        layerCount: layers.length,
      })),
    } satisfies DesignLibrary;
  });

  const subscribeLibrary = (projectId: ProjectId) =>
    SubscriptionRef.changes(revision).pipe(
      Stream.mapEffect(() => library(projectId)),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    );

  const subscribe = (designId: DesignId) =>
    SubscriptionRef.changes(revision).pipe(
      Stream.mapEffect(() => read(designId)),
      Stream.changesWith((left, right) => left.revision === right.revision),
    );

  const create = Effect.fn("Designs.create")(function* (input: DesignCreateInput) {
    yield* requireProject(input.projectId);
    const applied = applyDesignChanges([], input.layers ?? []);
    if ("problem" in applied) return yield* new DesignError({ message: applied.problem });
    const layers = applied.layers;
    const designId = DesignId.make(`design-${yield* random.uuidV4()}`);
    const now = yield* nowIso;
    const layersJson = yield* encodeLayers(layers).pipe(
      Effect.mapError(storageError("save the design")),
    );
    const inserted = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [count] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS "count" FROM designs WHERE project_id = ${input.projectId}`;
          if ((count?.count ?? 0) >= DESIGNS_PER_PROJECT_MAX) return false;
          yield* sql`
            INSERT INTO designs (design_id, project_id, name, layers_json, revision, created_at, updated_at)
            VALUES (${designId}, ${input.projectId}, ${input.name}, ${layersJson}, 1, ${now}, ${now})`;
          return true;
        }),
      )
      .pipe(Effect.mapError(storageError("save the design")));
    if (!inserted) {
      return yield* new DesignError({
        message: `A project keeps at most ${DESIGNS_PER_PROJECT_MAX} designs. Delete one first.`,
      });
    }
    yield* changed;
    return yield* read(designId);
  });

  const update = Effect.fn("Designs.update")(function* (input: DesignUpdateInput) {
    const current = yield* read(input.designId);
    const applied = applyDesignChanges(current.layers, input.layers ?? []);
    if ("problem" in applied) {
      return yield* new DesignError({ message: applied.problem, designId: input.designId });
    }
    const layersJson = yield* encodeLayers(applied.layers).pipe(
      Effect.mapError(storageError("save the design", input.designId)),
    );
    const now = yield* nowIso;
    // Guarded by revision so an edit that raced another never overwrites it.
    const saved = yield* sql<{ readonly revision: number }>`
      UPDATE designs SET name = ${input.name ?? current.name}, layers_json = ${layersJson},
        revision = revision + 1, updated_at = ${now}
      WHERE design_id = ${input.designId} AND revision = ${current.revision}
      RETURNING revision AS "revision"`.pipe(
      Effect.mapError(storageError("save the design", input.designId)),
    );
    if (saved.length === 0) {
      return yield* new DesignError({
        message: "The design changed while this edit was saving. Read it again and retry.",
        designId: input.designId,
      });
    }
    yield* changed;
    return yield* read(input.designId);
  });

  const deleteDesign = Effect.fn("Designs.delete")(function* (input: DesignDeleteInput) {
    const deleted = yield* sql<{ readonly id: string }>`
      DELETE FROM designs WHERE design_id = ${input.designId} RETURNING design_id AS "id"`.pipe(
      Effect.mapError(storageError("delete the design", input.designId)),
    );
    yield* changed;
    return { deleted: deleted.length > 0 };
  });

  return Designs.of({
    subscribeLibrary,
    subscribe,
    library,
    read,
    create,
    update,
    delete: deleteDesign,
  });
});

export const layer = Layer.effect(Designs, make);
