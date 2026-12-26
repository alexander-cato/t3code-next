import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { acquireAssetFile, type AssetFileLease } from "./pinnedAssetFile";
import { isPinnedTlsAddress } from "../native/pinnedTlsAddress";

class PinnedAssetFileError extends Schema.TaggedError<PinnedAssetFileError>()(
  "PinnedAssetFileError",
  { cause: Schema.Defect() },
) {}

const pinnedAssetFile = Atom.family((uri: string) =>
  Atom.make(
    Effect.acquireRelease(
      Effect.tryPromise({
        try: (signal) => {
          const lease = acquireAssetFile(uri, signal);
          // An interrupt may arrive before a resolved lease becomes owned by the scope.
          signal.addEventListener(
            "abort",
            () =>
              void lease.then(
                (file) => file?.dispose(),
                () => undefined,
              ),
            { once: true },
          );
          return lease;
        },
        catch: (cause) => new PinnedAssetFileError({ cause }),
      }).pipe(Effect.interruptible),
      (file) => Effect.sync(() => file?.dispose()),
    ),
  ).pipe(Atom.withLabel("mobile:pinned-asset-file")),
);

const noPinnedAssetFile = Atom.make(
  AsyncResult.initial<AssetFileLease | null, PinnedAssetFileError>(),
);

export function usePinnedAssetUri(uri: string | null) {
  const pinned = uri !== null && isPinnedTlsAddress(uri);
  const result = useAtomValue(pinned ? pinnedAssetFile(uri) : noPinnedAssetFile);
  return {
    uri: pinned
      ? result._tag === "Success" && !result.waiting
        ? (result.value?.uri ?? null)
        : null
      : uri,
    failed: pinned && result._tag === "Failure",
  };
}
