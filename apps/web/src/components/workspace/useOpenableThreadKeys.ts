import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadShells } from "../../state/threads";

const KEY_SEPARATOR = "\n";

// Keyed by the joined keys and answering with a joined string, so a shell change elsewhere, or
// one that leaves every answer the same, re-renders nothing.
const openableKeysAtom = Atom.family((joined: string) =>
  Atom.make((get) => {
    if (joined === "") return "";
    const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
    return joined
      .split(KEY_SEPARATOR)
      .filter((key) => {
        const ref = parseScopedThreadKey(key);
        if (ref === null) return false;
        const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
        return (
          shell !== null &&
          shell.archivedAt === null &&
          shell.deletedAt === null &&
          !hidden.has(threadKey(ref))
        );
      })
      .join(KEY_SEPARATOR);
  }).pipe(Atom.withLabel("web-workspace-openable-thread-keys")),
);

/** Which of `keys` the main area can show, the same rule as `isOpenableThreadKey`, in order. */
export function useOpenableThreadKeys(keys: readonly string[]): readonly string[] {
  const openable = useAtomValue(openableKeysAtom(keys.join(KEY_SEPARATOR)));
  return openable === "" ? [] : openable.split(KEY_SEPARATOR);
}
