// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const WORKTREE_CHANGED = "files changed since the inspection";

/**
 * Moves every file out beside the worktree before deleting, so a stop partway moves it all
 * back. Anything changed since the `inspectedSince` marker's timestamp was never inspected
 * and stops the move.
 */
export function removeWorktreeContents(worktreePath: string, inspectedSince?: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  let since: bigint | undefined;
  if (inspectedSince !== undefined) {
    const marker = fs.lstatSync(inspectedSince, { bigint: true });
    if (marker.dev !== fs.lstatSync(worktreePath, { bigint: true }).dev)
      throw new Error("the worktree is on another filesystem than its inspection marker");
    // An indexer can touch the marker later, which moves only its change time.
    since = marker.mtimeNs < marker.ctimeNs ? marker.mtimeNs : marker.ctimeNs;
  }
  // No ordinary write can set a file's change time back, unlike its modified time. The modified
  // time still catches edits where the move itself explains a newer change time.
  const refuseChanged = (target: string) => {
    if (since === undefined) return;
    const stat = fs.lstatSync(target, { bigint: true });
    if (
      stat.mtimeNs >= since ||
      (stat.ctimeNs >= since && movedHardLinks.get(stat.ino) !== stat.ctimeNs)
    )
      throw new Error(WORKTREE_CHANGED);
  };
  // Moving one name of a file moves the change time its other names share. pnpm links equal files
  // of different packages, and Git links the objects of local clones.
  const movedHardLinks = new Map<bigint, bigint>();
  const recordHardLink = (target: string) => {
    const stat = fs.lstatSync(target, { bigint: true });
    if (stat.nlink > 1n) movedHardLinks.set(stat.ino, stat.ctimeNs);
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  const moveTree = (from: string, to: string, check?: (target: string) => void) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      // The caller may rewrite the root's own `.git`, and Git verifies what that points to.
      if (from !== worktreePath || entry.name !== ".git") check?.(source);
      if (entry.isDirectory()) moveTree(source, target, check);
      else {
        fs.renameSync(source, target);
        if (check && since !== undefined) recordHardLink(target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside, refuseChanged);
  } catch (cause) {
    try {
      moveTree(aside, worktreePath);
    } catch (restoreCause) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    throw cause;
  }
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of movedLinks) fs.unlinkSync(link);
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
}
