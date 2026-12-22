// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build configs resolve the repository before an Effect runtime exists.
import * as NodeFS from "node:fs";

import { desktopForkIdentity } from "@t3tools/shared/desktopForkIdentity";

const REPOSITORY = /^(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/u;

const repositoryUrl = (repository: string | undefined) =>
  repository !== undefined && REPOSITORY.test(repository)
    ? `https://github.com/${repository}`
    : undefined;

/** GitHub's own word that the repository running the workflow is public. */
function workflowRepositoryIsPublic(env: NodeJS.ProcessEnv): boolean {
  if (!env.GITHUB_EVENT_PATH) return false;
  try {
    const event = JSON.parse(NodeFS.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    return (
      event?.repository?.full_name === env.GITHUB_REPOSITORY && event.repository.private === false
    );
  } catch {
    return false;
  }
}

/**
 * The public GitHub repository a build's bugs are reported to, or undefined when nothing names one.
 * Triage follows instructions from it and files issues there, so a build never guesses: not from
 * the manifest, which names the repository a fork came from, and not from a local `origin`, which
 * can be private.
 */
export function resolveSourceRepository(env: NodeJS.ProcessEnv): string | undefined {
  const named = env.T3CODE_SOURCE_REPOSITORY?.trim();
  if (named) return repositoryUrl(named);
  if (env.T3CODE_DESKTOP_FORK === "true") {
    return repositoryUrl(desktopForkIdentity.updateRepository);
  }
  return env.GITHUB_SERVER_URL === "https://github.com" && workflowRepositoryIsPublic(env)
    ? repositoryUrl(env.GITHUB_REPOSITORY)
    : undefined;
}
