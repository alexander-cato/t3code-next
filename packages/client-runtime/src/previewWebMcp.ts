import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

export type WebMcpDocument = NonNullable<PreviewSessionSnapshot["webMcp"]>;

/**
 * The page-tools state of the document a server tab shows, straight from the streamed snapshot.
 * The server clears it on navigation, reload and unsupported pages, so the snapshot is the only
 * authority: no client keeps its own copy that could hide another client's revoke.
 */
export function webMcpDocument(snapshot: PreviewSessionSnapshot | null): WebMcpDocument | null {
  if (snapshot?.runtime !== "server" || snapshot.navStatus._tag !== "Success") return null;
  return snapshot.webMcp ?? null;
}
