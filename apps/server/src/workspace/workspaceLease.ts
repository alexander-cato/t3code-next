// oxlint-disable effecttsgo/node-builtin-import -- lease wrappers do not require FileSystem/Path services
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;

// Resolve symlinks on the nearest existing ancestor so symlinked parents and
// removed-then-recreated checkouts share one semaphore key across callers.
const canonicalizeLeaseKey = async (cwd: string) => {
  let candidate = cwd;
  const missingSuffix: Array<string> = [];
  let links = 0;
  while (true) {
    try {
      const ancestor = await NodeFSP.realpath(candidate);
      // After missing/.. the next component may be a symlink. Resolve it before any later "..".
      const up = missingSuffix.indexOf("..");
      const rest = up < 0 ? [] : missingSuffix.splice(up + 1);
      const resolved = NodePath.resolve(ancestor, ...missingSuffix);
      if (rest.length === 0) return resolved;
      candidate = [resolved, ...rest].join(NodePath.sep);
      missingSuffix.length = 0;
      continue;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        break;
      }
    }
    const linkPath = candidate.replace(NodePath.sep === "/" ? /\/+$/ : /[/\\]+$/, "");
    const parent = NodePath.dirname(linkPath);
    if (!linkPath || parent === linkPath) break;
    const target = await NodeFSP.readlink(linkPath).catch(() => undefined);
    if (target !== undefined) {
      if (++links > 40) break;
      // Let the filesystem follow symlinks before interpreting any ".." components.
      candidate = NodePath.isAbsolute(target) ? target : `${parent}${NodePath.sep}${target}`;
    } else {
      missingSuffix.unshift(NodePath.basename(linkPath));
      candidate = parent;
    }
  }
  return NodePath.resolve(cwd);
};

// Share only in-flight lookups so a later turn cannot race a checkout to the
// same semaphore, and a subsequent operation can still observe a changed link.
const pendingKeys = new Map<string, Promise<string>>();
const leaseKey = (cwd: string) =>
  Effect.promise(() => {
    const pending = pendingKeys.get(cwd);
    if (pending) return pending;
    const key = canonicalizeLeaseKey(cwd).finally(() => pendingKeys.delete(cwd));
    pendingKeys.set(cwd, key);
    return key;
  });

/** One key for every spelling of a workspace path, whether or not the folder exists. */
export const workspaceKey = (cwd: string) =>
  Effect.zipWith(HostProcess.isWindows, leaseKey(cwd), (isWindows, key) =>
    isWindows ? key.toLowerCase() : key,
  );

const withCanonicalKey = <A, E, R>(
  cwd: string,
  run: (key: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.flatMap(workspaceKey(cwd), run);

const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(
    cwd: string,
    permits: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(cwd, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(cwd);
            }),
          ),
        );
    });
};

const workspaceLease = makeKeyedLease();
const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();
const turnStartLease = makeKeyedLease();

/** Exclusive over the folder: for work that removes, recreates or rewrites it. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => withCanonicalKey(cwd, (key) => workspaceLease(key, EXCLUSIVE, effect));

/** Waits out exclusive holders of the folder; shared holders never wait on each other. */
const withSharedWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(cwd, 1, effect);

// Aliases can name the same non-reentrant lease, and projects can list checkouts in opposite orders.
export const withTurnStartLeases = <A, E, R>(
  roots: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  if (roots.length === 1) return withTurnStartLease(roots[0]!, effect);
  return Effect.forEach(roots, (root) => withCanonicalKey(root, Effect.succeed), {
    concurrency: 8,
  }).pipe(
    Effect.flatMap((keys) =>
      [...new Set(keys)]
        .sort()
        .reduceRight(
          (next, key) => withSharedWorkspaceLease(key, turnStartLease(key, EXCLUSIVE, next)),
          effect,
        ),
    ),
  );
};

// Turn startup can recreate the checkout. Keep it apart from terminal startup
// and local Git changes, but let it overlap publishing an already prepared branch.
export const withTurnStartLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withCanonicalKey(cwd, (key) =>
    withSharedWorkspaceLease(key, turnStartLease(key, EXCLUSIVE, effect)),
  );

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Keep the branch stable and the directory alive through push and PR creation.
export const withGitActionLease = <A, E, R>(
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withCanonicalKey(cwd, (key) =>
    withSharedWorkspaceLease(
      key,
      checkoutLease(
        key,
        EXCLUSIVE,
        run((effect) => turnStartLease(key, 1, effect)),
      ),
    ),
  );

// A branch switch may already have passed its idle check. Reserve it before
// waiting for a push, so a later turn cannot start on the outgoing branch.
export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withCanonicalKey(cwd, (key) =>
    withSharedWorkspaceLease(key, turnStartLease(key, 1, checkoutLease(key, EXCLUSIVE, effect))),
  );

// Terminal startup can recreate a removed worktree, so opens on one path exclude
// each other; they hold the folder shared so they do not wait for Git work.
export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withCanonicalKey(cwd, (key) =>
    terminalLease(key, EXCLUSIVE, withSharedWorkspaceLease(key, turnStartLease(key, 1, effect))),
  );

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwd: string;
  waited?: boolean;
  readonly kind: "restore" | "turn-start" | "terminal" | "bind" | "remove";
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

export const overlaps = (path: Path.Path, left: string, right: string) =>
  contains(path, left, right) || contains(path, right, left);

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  ((a.kind === "bind" && b.kind === "bind") ||
    a.kind === "remove" ||
    b.kind === "remove" ||
    (a.kind !== "terminal" &&
      b.kind !== "terminal" &&
      (a.kind === "restore" || b.kind === "restore"))) &&
  overlaps(path, a.cwd, b.cwd);

const reserve = (
  path: Path.Path,
  reservation: Reservation,
  tracker: Quiescence.QuiescenceTracker,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        reservation.waited = true;
        return tracker
          .waiting(Deferred.await(reservationReleased))
          .pipe(Effect.andThen(reserve(path, reservation, tracker)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
export const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalize(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonical) => {
        const reservation: Reservation = { cwd: canonical, kind };
        return Quiescence.Quiescence.pipe(
          Effect.flatMap((tracker) => reserve(path, reservation, tracker)),
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");

/** Startup in a descendant or alias must also exclude checkout removal. */
export const withTerminalStartReservation = withReservation("terminal");

// A binding requested during the final inspection wins before any mutation.
// Once removal starts it serializes the actual binding until the lease ends.
const pendingBindings = new Set<Reservation>();
export const bindingRequested = (path: Path.Path, root: string) =>
  [...pendingBindings].some((entry) => overlaps(path, root, entry.cwd));

const reserveBinding = <A, E, R>(
  path: Path.Path,
  cwd: string,
  use: (request: Reservation) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const request: Reservation = { kind: "bind", cwd };
      pendingBindings.add(request);
      return request;
    }),
    (request) =>
      Quiescence.Quiescence.pipe(
        Effect.flatMap((tracker) => reserve(path, request, tracker)),
        // Once admitted, the reservation registry itself conflicts with removal;
        // pending only covers the race before admission.
        Effect.andThen(
          Effect.sync(() => {
            pendingBindings.delete(request);
          }),
        ),
        Effect.andThen(Effect.suspend(() => use(request))),
      ),
    (request) =>
      Effect.sync(() => {
        pendingBindings.delete(request);
      }).pipe(Effect.andThen(release(request))),
  );

export const withBindingReservation = <A, E, R>(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
  effect: Effect.Effect<A, E, R>,
) =>
  canonicalize(fs, path, target).pipe(
    Effect.flatMap((cwd) => reserveBinding(path, cwd, () => effect)),
  );

// A missing destination can be a recorded, restorable worktree. It must never
// be accepted because a removal completed while the binding waited.
const bindingTarget = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, path: Path.Path, target: string) {
    const entry = yield* fs
      .lstat(target)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (!entry) {
      let parent = path.dirname(target);
      while (
        parent !== path.dirname(parent) &&
        !(yield* fs
          .lstat(parent)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null))))
      )
        parent = path.dirname(parent);
      const base = yield* fs.realPath(parent);
      return { cwd: path.resolve(base, path.relative(parent, target)), identity: null };
    }
    const cwd = yield* fs.realPath(target);
    const info = yield* fs.stat(cwd);
    if (info.type !== "Directory" || Option.isNone(info.ino) || info.ino.value === 0n) return null;
    return {
      cwd,
      identity: [info.dev, info.ino.value, Option.getOrNull(info.birthtime)?.getTime()].join(":"),
    };
  },
  Effect.orElseSucceed(() => null),
);

export const withBindingWrite = Effect.fn("withBindingWrite")(function* <A, E, R, F>(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
  changed: Effect.Effect<never, F>,
  write: (verify: Effect.Effect<void, F>) => Effect.Effect<A, E, R>,
) {
  const before = yield* bindingTarget(fs, path, target);
  if (!before) return yield* changed;
  return yield* reserveBinding(path, before.cwd, (request) =>
    write(
      Effect.gen(function* () {
        const after = yield* bindingTarget(fs, path, target);
        if (
          !after ||
          after.cwd !== before.cwd ||
          after.identity !== before.identity ||
          (request.waited && !after.identity)
        )
          return yield* changed;
      }),
    ),
  );
});

/** Maintenance yields to existing users instead of queuing behind a long startup. */
export const withRemovalReservation = <A, E, R>(
  path: Path.Path,
  canonicalRoot: string,
  busy: Effect.Effect<A>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const reservation: Reservation = { cwd: canonicalRoot, kind: "remove" };
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) return busy;
    }
    reservations.add(reservation);
    return effect.pipe(Effect.ensuring(release(reservation)));
  });
