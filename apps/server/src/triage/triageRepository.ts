import * as Effect from "effect/Effect";

import packageJson from "../../package.json" with { type: "json" };
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";

/**
 * The repository whose source this server runs, where its bugs are reported, or null when unknown.
 * A build carries it in its manifest; a server run from source reads its checkout's remotes.
 */
export const resolveTriageRepositoryUrl = Effect.fn("triage.resolveTriageRepositoryUrl")(
  function* () {
    // An installed package can sit inside someone's own project, whose remotes say nothing here.
    if (!import.meta.url.endsWith(".ts")) {
      const { url }: { readonly url: string | null } = packageJson.repository;
      return url;
    }
    const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const identity = yield* identities
      .resolve(import.meta.dirname)
      .pipe(Effect.orElseSucceed(() => null));
    return identity?.canonicalKey.startsWith("github.com/")
      ? `https://${identity.canonicalKey}`
      : null;
  },
);
