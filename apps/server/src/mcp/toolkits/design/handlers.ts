import {
  type Design,
  type DesignError,
  type DesignId,
  OrchestratorMcpFailure,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Designs from "../../../design/Designs.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesignToolkit } from "./tools.ts";

const invalid = (error: DesignError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

/** The named project, or the calling thread's. */
const targetProject = Effect.fn("DesignToolkit.targetProject")(function* (
  requested: ProjectId | undefined,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This MCP credential does not grant orchestration capabilities.",
    });
  }
  if (requested !== undefined) return requested;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell =
    scope.thread === undefined
      ? null
      : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.orElseSucceed(() => null));
  if (shell === null) {
    return yield* new OrchestratorMcpFailure({
      code: "target_required",
      message: "Pass projectId: this MCP client is not running inside a T3 thread.",
    });
  }
  return shell.projectId;
});

/** A design outside the caller's project reads as missing, as it would to a client there. */
const designInProject = Effect.fn("DesignToolkit.designInProject")(function* (
  projectId: ProjectId,
  designId: DesignId,
) {
  const designs = yield* Designs.Designs;
  const design = yield* designs.read(designId).pipe(Effect.mapError(invalid));
  if (design.projectId !== projectId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Design ${designId} is not in project ${projectId}.`,
    });
  }
  return design;
});

const summary = (design: Design) => ({
  designId: design.id,
  name: design.name,
  revision: design.revision,
  layerCount: design.layers.length,
});

export const layer = McpToolAccess.toLayer(DesignToolkit, {
  t3_design_read: McpToolAccess.reads(({ projectId, designId }) =>
    Effect.gen(function* () {
      const target = yield* targetProject(projectId);
      if (designId !== undefined) return { design: yield* designInProject(target, designId) };
      const designs = yield* Designs.Designs;
      return { library: yield* designs.library(target).pipe(Effect.mapError(invalid)) };
    }),
  ),
  // Designs belong to a project, not a thread, and change nothing an agent runs.
  t3_design_write: McpToolAccess.writes(
    ({ projectId, designId, name, replace, layers }) =>
      Effect.gen(function* () {
        const target = yield* targetProject(projectId);
        const designs = yield* Designs.Designs;
        if (designId === undefined) {
          if (name === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Name the new design, or pass designId to revise one.",
            });
          }
          const created = yield* designs
            .create({ projectId: target, name, ...(layers === undefined ? {} : { layers }) })
            .pipe(Effect.mapError(invalid));
          return summary(created);
        }
        yield* designInProject(target, designId);
        const updated = yield* designs
          .update({
            designId,
            ...(name === undefined ? {} : { name }),
            ...(replace === undefined ? {} : { replace }),
            ...(layers === undefined ? {} : { layers }),
          })
          .pipe(Effect.mapError(invalid));
        return summary(updated);
      }),
    { linkedCallers: "allowed" },
  ),
});
