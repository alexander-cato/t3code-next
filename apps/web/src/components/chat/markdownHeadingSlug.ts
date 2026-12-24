import { githubHeadingSlug } from "@t3tools/shared/markdownStreamBlocks";

import { wordsHast, type WordsHastOptions } from "../../markdown/wordsHast";
import { hastPlainTextDeep } from "./markdownHast.logic";

const MAX_HEADING_SLUG_CACHE_ENTRIES = 512;
const headingSlugCaches = new WeakMap<WordsHastOptions, Map<string, string | null>>();

function hastElementHasExplicitId(node: unknown): boolean {
  if (typeof node !== "object" || node === null) return false;
  const candidate = node as {
    readonly type?: unknown;
    readonly properties?: { readonly id?: unknown };
    readonly children?: ReadonlyArray<unknown>;
  };
  if (candidate.type === "element" && candidate.properties?.id !== undefined) return true;
  return candidate.children?.some(hastElementHasExplicitId) ?? false;
}

export function resolveMarkdownHeadingSlug(
  headingText: string,
  markdown: WordsHastOptions,
): string | undefined {
  let cache = headingSlugCaches.get(markdown);
  if (!cache) {
    cache = new Map();
    headingSlugCaches.set(markdown, cache);
  }
  const cached = cache.get(headingText);
  if (cached !== undefined) return cached ?? undefined;
  const tree = wordsHast(`# ${headingText}`, markdown);
  const heading = tree.children.length === 1 ? tree.children[0] : undefined;
  let slug: string | null = null;
  if (
    heading?.type === "element" &&
    heading.tagName === "h1" &&
    !heading.children.some(hastElementHasExplicitId)
  ) {
    const computedSlug = githubHeadingSlug(hastPlainTextDeep(heading));
    const expectedId = computedSlug ? `user-content-${computedSlug}` : undefined;
    if (heading.properties?.id === expectedId) {
      slug = computedSlug;
    }
  }
  if (cache.size >= MAX_HEADING_SLUG_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(headingText, slug);
  return slug ?? undefined;
}
