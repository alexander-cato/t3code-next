import { expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Designs from "./Designs.ts";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";

const project = ProjectId.make("project:site");
const other = ProjectId.make("project:other");

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const projects = yield* ProjectService.ProjectService;
    for (const projectId of [project, other]) {
      yield* projects.create({
        commandId: CommandId.make(`create:${projectId}`),
        projectId,
        title: projectId,
        workspaceRoot: yield* fs.makeTempDirectoryScoped({ prefix: "t3-designs-" }),
      });
    }
  }),
).pipe(
  Layer.provideMerge(Designs.layer),
  Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "designs" })),
);

it.effect("creates a design, merges changes into layers, and lists it in its project", () =>
  Effect.gen(function* () {
    const designs = yield* Designs.Designs;
    const created = yield* designs.create({
      projectId: project,
      name: "Landing",
      layers: [
        { id: "hero", kind: "frame", width: 800, height: 400, fill: "#111" },
        { id: "title", kind: "text", parentId: "hero", x: 40, y: 40, width: 400, height: 60 },
        { id: "cta", kind: "rect", parentId: "hero", x: 40, y: 200, width: 160, height: 48 },
      ],
    });
    expect(created.revision).toBe(1);
    expect(created.layers.find((layer) => layer.id === "hero")).toMatchObject({ x: 0, y: 0 });

    const revised = yield* designs.update({
      designId: created.id,
      layers: [
        { id: "title", text: "Ship faster", fontSize: 48 },
        { id: "cta", parentId: null },
        { id: "hero", remove: true },
      ],
    });
    // Removing the frame takes the text inside it; the moved button survives at the top level.
    expect(revised.layers).toEqual([
      { id: "cta", kind: "rect", x: 40, y: 200, width: 160, height: 48 },
    ]);
    expect(revised.revision).toBe(2);

    yield* designs.create({ projectId: other, name: "Elsewhere" });
    const [library] = yield* Stream.runCollect(
      designs.subscribeLibrary(project).pipe(Stream.take(1)),
    );
    expect(library?.designs.map(({ name, layerCount }) => ({ name, layerCount }))).toEqual([
      { name: "Landing", layerCount: 1 },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses layer trees that cannot render, and unknown projects", () =>
  Effect.gen(function* () {
    const designs = yield* Designs.Designs;
    const created = yield* designs.create({
      projectId: project,
      name: "Card",
      layers: [{ id: "box", kind: "rect", width: 10, height: 10 }],
    });
    const refusal = (layers: Parameters<typeof designs.update>[0]["layers"]) =>
      designs.update({ designId: created.id, ...(layers ? { layers } : {}) }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

    expect(
      yield* refusal([{ id: "label", kind: "text", parentId: "box", width: 5, height: 5 }]),
    ).toBe('Layer "label" sits in "box", which is not a frame.');
    expect(yield* refusal([{ id: "new" }])).toBe('New layer "new" needs kind, width and height.');
    expect(
      yield* refusal([
        { id: "a", kind: "frame", width: 1, height: 1, parentId: "b" },
        { id: "b", kind: "frame", width: 1, height: 1, parentId: "a" },
      ]),
    ).toBe('Layer "a" is inside itself.');
    expect((yield* designs.read(created.id)).revision).toBe(1);

    const missing = yield* designs
      .create({ projectId: ProjectId.make("project:missing"), name: "Nope" })
      .pipe(Effect.flip);
    expect(missing.message).toBe("Project not found.");
  }).pipe(Effect.provide(layer)),
);
