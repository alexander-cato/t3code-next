import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

import type { FileSaveTarget } from "../fileSaveSessions";
import { getProjectFileContents, getProjectFileQueryAtom } from "../projectFilesQueryState";
import type { Monaco } from "./loadMonaco";
import { acquireWorkspaceModel, type WorkspaceModel } from "./monacoModels";
import { importCandidatePaths, parentDirectory } from "./monacoSupport";

/** Keeps a file with many imports from fanning out into a burst of reads. */
const MAX_RELATED_FILES = 40;

const quiet = { reportFailure: false, reportDefect: false } as const;

async function listFiles(target: FileSaveTarget, directoryPath: string, signal: AbortSignal) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.listEntries({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, ...(directoryPath ? { directoryPath } : {}) },
    }),
    { ...quiet, label: "monaco related files", signal },
  );
  if (result._tag !== "Success") return new Set<string>();
  return new Set(
    result.value.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path),
  );
}

async function readContents(target: FileSaveTarget, signal: AbortSignal) {
  // An open or edited file's draft is newer than the disk.
  const known = getProjectFileContents(target.environmentId, target.cwd, target.relativePath);
  if (known !== undefined) return known;
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(target.environmentId, target.cwd, target.relativePath),
    { ...quiet, label: "monaco related file", signal },
  );
  if (result._tag !== "Success" || result.value.truncated || result.value.exists === false) {
    return null;
  }
  return result.value.contents;
}

/**
 * Loads the workspace files a script imports as models, so diagnostics, go to definition, and
 * rename see across files. Only direct imports load; their own imports stay unresolved.
 */
export async function loadRelatedModels(
  monaco: Monaco,
  target: FileSaveTarget,
  specifiers: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<ReadonlyArray<WorkspaceModel>> {
  const imports = specifiers.flatMap((specifier) => {
    const candidates = importCandidatePaths(target.relativePath, specifier);
    return candidates ? [candidates] : [];
  });
  const directories = new Set(imports.flatMap((candidates) => candidates.map(parentDirectory)));
  const listings = await Promise.all(
    [...directories].map(
      async (directory) => [directory, await listFiles(target, directory, signal)] as const,
    ),
  );
  const files = new Map(listings);
  const paths = new Set<string>();
  for (const candidates of imports) {
    const found = candidates.find((candidate) =>
      files.get(parentDirectory(candidate))?.has(candidate),
    );
    if (found && found !== target.relativePath) paths.add(found);
    if (paths.size >= MAX_RELATED_FILES) break;
  }
  const loaded = await Promise.all(
    [...paths].map(async (relativePath) => {
      const related = { ...target, relativePath };
      const contents = await readContents(related, signal);
      if (contents === null || signal.aborted) return null;
      return acquireWorkspaceModel(monaco, related, contents);
    }),
  );
  const models = loaded.filter((model): model is WorkspaceModel => model !== null);
  if (signal.aborted) {
    for (const model of models) model.release();
    return [];
  }
  return models;
}
