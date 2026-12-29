import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import {
  ambiguousProjectRemoteDetail,
  parseGitRemoteHost,
  parseGitRemotes,
  selectProjectRemote,
} from "@t3tools/source-control-core/shared/definition";
import { definition } from "../shared/definition.ts";
import { isGitHubHost } from "./GitHubCredentials.ts";

export interface GitHubRepositoryLocator {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

function remoteHost(url: string) {
  return gitHubApiHostForRemote(url) ?? parseGitRemoteHost(url)?.host;
}

export function remoteRepository(url: string): string | null {
  const host = remoteHost(url);
  const [, owner, name, ...rest] = normalizeGitRemoteUrl(url).split("/");
  return host && owner && name && rest.length === 0 ? `${host}/${owner}/${name}` : null;
}

/**
 * The checkout's own repository, or why it has none on the host. `gh`'s saved default is not
 * read: `gh repo clone` points it at a fork's parent.
 */
export function resolveGitHubRepository(input: {
  readonly remotes: string;
  readonly hostHint: string | undefined;
  readonly defaultHost: string;
}): {
  readonly host: string;
  readonly locator: GitHubRepositoryLocator | null;
  readonly problem?: string;
} {
  const remotes = parseGitRemotes(input.remotes, "fetch");
  const primary = selectProjectRemote(new Map(remotes.map(({ name, url }) => [name, url])));
  const host =
    input.hostHint === undefined
      ? ((primary && gitHubApiHostForRemote(primary.remoteUrl)) ?? input.defaultHost)
      : apiHostForHint(input.hostHint, remotes);
  if (!primary) {
    return {
      host,
      locator: null,
      problem: ambiguousProjectRemoteDetail(remotes.map(({ name }) => name)),
    };
  }
  // Another remote on this host does not stand in for a project that lives elsewhere.
  const [repositoryHost, owner, name] = remoteRepository(primary.remoteUrl)?.split("/") ?? [];
  if (repositoryHost !== host || !owner || !name) {
    return {
      host,
      locator: null,
      problem: `The remote ${primary.remoteName} (${normalizeGitRemoteUrl(primary.remoteUrl)}) is not a GitHub repository on ${host}. Point it at the right repository with: git remote set-url ${primary.remoteName} <url>`,
    };
  }
  return { host, locator: { host, owner, name } };
}

export function parseGitHubRepositorySelector(
  selector: string,
  defaultHost: string,
): GitHubRepositoryLocator | null {
  // Like gh, a clone URL's `.git` comes off the path, before any trailing slash, query or fragment.
  const withoutGitSuffix = (path: string) => path.replace(/\.git\/*$/i, "");
  const trimmed = selector.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const [owner, name, ...rest] = withoutGitSuffix(url.pathname).split("/").filter(Boolean);
      return owner && name && rest.length === 0
        ? { host: url.host.toLowerCase(), owner, name }
        : null;
    } catch {
      return null;
    }
  }
  const scp = /^[^-@/\\:\s][^/\\:\s]*@([^@:/\s]+):(.+)$/.exec(trimmed);
  if (scp !== null) {
    const sshHost = scp[1]!.toLowerCase();
    // Hostname characters plus `_`, which SSH aliases such as `github.com-work_user` use.
    if (!/^[a-z0-9._-]+$/.test(sshHost)) return null;
    // A GitHub Enterprise host can't be recognised by name; trust it when it is the configured one.
    const host =
      gitHubApiHostForRemote(trimmed) ?? (sshHost === defaultHost.toLowerCase() ? sshHost : null);
    const [owner, name, ...rest] = withoutGitSuffix(scp[2]!).split("/").filter(Boolean);
    return host !== null && owner && name && rest.length === 0 ? { host, owner, name } : null;
  }
  const parts = withoutGitSuffix(trimmed).split("/").filter(Boolean);
  if (parts.length === 2) return { host: defaultHost, owner: parts[0]!, name: parts[1]! };
  const host = parts[0]?.toLowerCase();
  if (parts.length === 3 && host !== undefined && isGitHubHost(host))
    return { host, owner: parts[1]!, name: parts[2]! };
  return null;
}

export function parsePullRequestReference(
  reference: string,
):
  | { readonly kind: "number"; readonly number: number }
  | { readonly kind: "url"; readonly locator: GitHubRepositoryLocator; readonly number: number }
  | { readonly kind: "branch"; readonly headSelector: string } {
  const headSelector = trimAsciiWhitespace(reference);
  const numbered = /^#?([1-9]\d*)$/.exec(headSelector);
  if (numbered) return { kind: "number", number: Number(numbered[1]) };
  const urlText = reference.trim();
  if (/^https?:\/\//i.test(urlText)) {
    try {
      const url = new URL(urlText);
      const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(url.pathname);
      if (match) {
        return {
          kind: "url",
          locator: { host: url.host.toLowerCase(), owner: match[1]!, name: match[2]! },
          number: Number(match[3]),
        };
      }
    } catch {}
  }
  return { kind: "branch", headSelector };
}

// An additional dot is a real DNS host, never a github.com SSH alias.
const GITHUB_DOT_COM_SSH_ALIAS = /^github\.com-[a-z0-9_-]+$/u;

function apiHostForSshAlias(host: string): string | null | undefined {
  if (!host.includes(".")) return host.includes("github") ? "github.com" : null;
  return GITHUB_DOT_COM_SSH_ALIAS.test(host) ? "github.com" : undefined;
}

/** Recognized GitHub SSH aliases use github.com for API requests. */
export function gitHubApiHostForRemote(remoteUrl: string): string | null {
  const remote = parseGitRemoteHost(remoteUrl);
  if (remote === null) return null;
  const parsed = URL.parse(`https://${remote.host}`);
  if (parsed === null) return null;
  const host = parsed.host.toLowerCase();
  if (isSshRemoteUrl(remoteUrl)) {
    const aliased = apiHostForSshAlias(host);
    if (aliased !== undefined) return aliased;
  }
  return definition.recognizeRemote(remote) === null ? null : host;
}

function apiHostForHint(host: string, remotes: ReadonlyArray<{ readonly url: string }>): string {
  const normalized = host.toLowerCase();
  if (GITHUB_DOT_COM_SSH_ALIAS.test(normalized)) {
    const matching = remotes.filter(
      (remote) => normalizeGitRemoteUrl(remote.url).split("/")[0] === normalized,
    );
    // A hint carries no transport; an HTTPS remote or missing evidence must not select
    // the github.com endpoint and credentials for a dotted host.
    if (matching.length === 0 || matching.some((remote) => !isSshRemoteUrl(remote.url)))
      return normalized;
  }
  return apiHostForSshAlias(normalized) ?? normalized;
}
