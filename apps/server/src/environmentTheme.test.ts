import { EnvironmentThemeFile } from "@t3tools/contracts/server";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";

const encodeThemeFile = Schema.encodeSync(Schema.fromJsonString(EnvironmentThemeFile));

const NIGHTFALL_THEME: EnvironmentThemeFile = {
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
};

const SHARED_THEME: EnvironmentThemeFile = {
  version: 1,
  name: "Shared Light",
  appearance: "light",
  colors: { canvas: "#eff1f5", accent: "#1e66f5" },
};

const withEnvironmentThemes = <A, E>(
  seeds: Readonly<Record<string, string>>,
  body: Effect.Effect<
    A,
    E,
    | EnvironmentTheme.EnvironmentThemeService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
  options: {
    /** Receives each theme and appearance the service makes the environment default. */
    selected?: Array<{ readonly theme?: string; readonly appearance?: string }>;
    linkTarget?: string;
    wrapFileSystem?: (fs: FileSystem.FileSystem, themesDir: string) => FileSystem.FileSystem;
    /** When returning true, `updateSettings` fails so `apply` exercises its rollback path. */
    failSelect?: () => boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-environment-theme-" });
    const themesDir = path.join(baseDir, "userdata", "themes");
    if (options.linkTarget === undefined) {
      yield* fs.makeDirectory(themesDir, { recursive: true });
    } else {
      yield* fs.makeDirectory(path.dirname(themesDir), { recursive: true });
      yield* fs.symlink(options.linkTarget, themesDir);
    }
    for (const [filename, contents] of Object.entries(seeds)) {
      yield* fs.writeFileString(path.join(themesDir, filename), contents);
    }

    const layerSettings =
      options.selected === undefined && options.failSelect === undefined
        ? ServerSettingsService.layerTest()
        : Layer.effect(
            ServerSettingsService,
            Effect.map(ServerSettingsService, (settings) =>
              ServerSettingsService.of({
                ...settings,
                updateSettings: (patch) =>
                  (options.failSelect?.()
                    ? Effect.fail(
                        new ServerSettingsError({
                          operation: "write-file",
                          settingsPath: path.join(baseDir, "settings.json"),
                        }),
                      )
                    : settings.updateSettings(patch)
                  ).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        options.selected?.push({
                          ...(patch.defaultTheme === undefined
                            ? {}
                            : { theme: patch.defaultTheme }),
                          ...(patch.defaultAppearance === undefined
                            ? {}
                            : { appearance: patch.defaultAppearance }),
                        });
                      }),
                    ),
                  ),
              }),
            ),
          ).pipe(Layer.provide(ServerSettingsService.layerTest()));

    return yield* body.pipe(
      Effect.provide(
        EnvironmentTheme.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(layerSettings),
          Layer.provide(
            Layer.succeed(FileSystem.FileSystem, options.wrapFileSystem?.(fs, themesDir) ?? fs),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const currentThemes = Effect.gen(function* () {
  const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
  return yield* environmentTheme.current;
});

describe("environment theme", () => {
  it.effect("follows the directory rather than the set read at start", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );
        assert.equal((yield* currentThemes).length, 2);

        yield* fs.remove(path.join(environmentThemesDir, "nightfall.json"));
        assert.deepEqual(
          (yield* currentThemes).map((theme) => theme.id),
          ["shared-light"],
        );
      }),
    ),
  );

  it.effect("never replays a set older than the snapshot it started from", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );
        const seen = yield* Queue.unbounded<ReadonlyArray<{ readonly id: string }>>();
        yield* Stream.runForEach(environmentTheme.streamChanges, (themes) =>
          Queue.offer(seen, themes),
        ).pipe(Effect.forkScoped);
        assert.deepEqual(
          (yield* Queue.take(seen)).map((theme) => theme.id),
          ["nightfall", "shared-light"],
        );
        yield* fs.remove(path.join(environmentThemesDir, "nightfall.json"));
        yield* currentThemes;
        assert.deepEqual(
          (yield* Queue.take(seen)).map((theme) => theme.id),
          ["shared-light"],
        );
      }),
    ),
  );

  const restoreLinkedThemesBetweenProbes = (moveAt: "before listing" | "after listing") =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-linked-themes-" });
      const active = path.join(fixture, "active");
      const previous = path.join(fixture, "previous");
      const target = path.join(active, "shared", "themes");
      yield* fs.makeDirectory(target, { recursive: true });

      const resumeProbes = yield* Deferred.make<void>();
      const watchSubscribed = yield* Deferred.make<void>();
      const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      let holdProbes = false;
      let moveOnNextRead = false;
      yield* withEnvironmentThemes(
        { "shared-light.json": encodeThemeFile(SHARED_THEME) },
        Effect.gen(function* () {
          const service = yield* EnvironmentTheme.EnvironmentThemeService;
          const snapshots = yield* service.streamChanges.pipe(
            Stream.map((themes) => themes.map((theme) => theme.name)),
            Stream.toQueue({ capacity: "unbounded" }),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Shared Light"]);
          yield* Deferred.await(watchSubscribed);
          yield* Queue.offer(watchEvents, { _tag: "Update", path: "shared-light.json" });
          assert.deepEqual(yield* Queue.take(snapshots), []);
          yield* fs.writeFileString(
            path.join(previous, "shared", "themes", "nightfall.json"),
            encodeThemeFile(NIGHTFALL_THEME),
          );
          yield* fs.rename(previous, active);
          yield* Deferred.succeed(resumeProbes, undefined);
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);
        }),
        {
          linkTarget: target,
          wrapFileSystem: (fs, linkedEntry) =>
            FileSystem.FileSystem.of({
              ...fs,
              watch: (_directory, options) =>
                Stream.unwrap(
                  Effect.gen(function* () {
                    // The injected event drives the first refresh. Only a replacement watch
                    // after restoration gets the automatic refresh from onReady.
                    if (yield* Deferred.isDone(resumeProbes)) {
                      options?.onReady?.();
                    }
                    yield* Deferred.succeed(watchSubscribed, undefined);
                    return Stream.fromQueue(watchEvents).pipe(
                      Stream.tap(() =>
                        Effect.sync(() => {
                          holdProbes = true;
                          moveOnNextRead = true;
                        }),
                      ),
                    );
                  }),
                ),
              readDirectory: (directory, options) =>
                Effect.suspend(() => {
                  const read = fs.readDirectory(directory, options);
                  if (directory !== linkedEntry || !moveOnNextRead) return read;
                  moveOnNextRead = false;
                  const move = fs.rename(active, previous);
                  return moveAt === "before listing"
                    ? move.pipe(Effect.andThen(read))
                    : read.pipe(Effect.tap(() => move));
                }),
              stat: (entry) =>
                Effect.suspend(() => {
                  if (entry !== linkedEntry) return fs.stat(entry);
                  const statAfterRestore = Deferred.await(resumeProbes).pipe(
                    Effect.andThen(fs.stat(entry)),
                  );
                  if (holdProbes) return statAfterRestore;
                  // A probe already in flight must also wait if the move starts before it returns.
                  return fs.stat(entry).pipe(
                    Effect.exit,
                    Effect.flatMap((result) => (holdProbes ? statAfterRestore : result)),
                  );
                }),
            }),
        },
      );
    }).pipe(Effect.provide(NodeServices.layer));

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "publishes themes when a linked theme tree vanishes after listing and returns between probes",
    () => restoreLinkedThemesBetweenProbes("after listing"),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "publishes themes when a linked theme directory's original grandparent is restored between probes",
    () => restoreLinkedThemesBetweenProbes("before listing"),
  );

  it.effect("skips invalid files while keeping valid ones", () =>
    withEnvironmentThemes(
      {
        "nightfall.json": encodeThemeFile(NIGHTFALL_THEME),
        "notepad.json": `\uFEFF${encodeThemeFile(SHARED_THEME)}`,
        "unresolved.json":
          '{ "name": "X", "appearance": "dark", "canvas": "{{ background }}", "accent": "#7aa2f7" }',
        "malformed.json": "{ not json",
        "no-colors.json": '{ "name": "Empty", "appearance": "dark" }',
        "Bad Name.json": encodeThemeFile(SHARED_THEME),
        "ocean.json": encodeThemeFile(SHARED_THEME),
        "dark.json": encodeThemeFile(SHARED_THEME),
        "notes.txt": "not a theme",
      },
      Effect.gen(function* () {
        assert.deepEqual(
          (yield* currentThemes).map((theme) => theme.id),
          ["nightfall", "notepad"],
        );
      }),
    ),
  );

  it.effect("publishes and selects a theme, and refuses unsafe CSS and unknown ids", () => {
    const selected: Array<{ readonly theme?: string; readonly appearance?: string }> = [];
    return withEnvironmentThemes(
      {},
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        // A comment may name an address. Only a rule that loads one is refused.
        const css =
          "/* from url(https://example.com/guide) */ [data-chat-header] { border-bottom: 1px solid red; }";
        yield* themes.apply({ themeId: "agent-look", theme: { ...NIGHTFALL_THEME, css } });
        assert.deepEqual(yield* themes.current, [{ id: "agent-look", ...NIGHTFALL_THEME, css }]);

        const leaky = yield* themes
          .apply({
            themeId: "leaky",
            theme: {
              ...NIGHTFALL_THEME,
              css: 'input[value^="a"] { background: url(https://example.com/a); }',
            },
          })
          .pipe(Effect.flip);
        assert.match(leaky.message, /loads files/);
        const reserved = yield* themes
          .apply({ themeId: "dark", theme: NIGHTFALL_THEME })
          .pipe(Effect.flip);
        assert.match(reserved.message, /not a valid theme id/);
        const unknown = yield* themes.apply({ themeId: "missing" }).pipe(Effect.flip);
        assert.match(unknown.message, /not a built-in or published theme/);
        yield* themes.apply({ themeId: "grove" });
        yield* themes.apply({ themeId: "grove", appearance: "dark" });
        yield* themes.apply({ appearance: "light" });

        assert.deepEqual(
          (yield* themes.current).map((theme) => theme.id),
          ["agent-look"],
        );
        // Only a theme that was published or already exists becomes the environment theme.
        assert.deepEqual(selected, [
          { theme: "agent-look" },
          { theme: "grove" },
          { theme: "grove", appearance: "dark" },
          { appearance: "light" },
        ]);
      }),
      { selected },
    );
  });

  it.effect("switches back to the stock theme after selecting another", () => {
    const selected: Array<{ readonly theme?: string; readonly appearance?: string }> = [];
    return withEnvironmentThemes(
      {},
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        yield* themes.apply({ themeId: "agent-look", theme: NIGHTFALL_THEME });
        yield* themes.apply({ themeId: "t3-code" });
        assert.deepEqual(selected, [{ theme: "agent-look" }, { theme: "" }]);
      }),
      { selected },
    );
  });

  it.effect(
    "does not broadcast a refused publish, and still broadcasts updates and reverts",
    () => {
      let failSelect = false;
      const seeds = Object.fromEntries(
        Array.from({ length: 32 }, (_, index) => [
          `t${String(index).padStart(2, "0")}.json`,
          encodeThemeFile(NIGHTFALL_THEME),
        ]),
      );
      const expectedIds = Object.keys(seeds).map((name) => name.slice(0, -5));
      return withEnvironmentThemes(
        seeds,
        Effect.gen(function* () {
          const themes = yield* EnvironmentTheme.EnvironmentThemeService;
          const seen =
            yield* Queue.unbounded<ReadonlyArray<{ readonly id: string; readonly name: string }>>();
          yield* Stream.runForEach(themes.streamChanges, (next) => Queue.offer(seen, next)).pipe(
            Effect.forkScoped,
          );
          assert.deepEqual(
            (yield* Queue.take(seen)).map((theme) => theme.id),
            expectedIds,
          );

          const refused = yield* themes
            .apply({ themeId: "a-overflow", theme: SHARED_THEME })
            .pipe(Effect.flip);
          assert.equal(refused._tag, "EnvironmentThemeRefusedError");

          // The next broadcast is the valid update, so the refused set never reached subscribers.
          yield* themes.apply({ themeId: "t00", theme: SHARED_THEME });
          const updated = yield* Queue.take(seen);
          assert.deepEqual(
            updated.map((theme) => theme.id),
            expectedIds,
          );
          assert.equal(updated.find((theme) => theme.id === "t00")?.name, "Shared Light");

          failSelect = true;
          const unselected = yield* themes
            .apply({ themeId: "t00", theme: NIGHTFALL_THEME })
            .pipe(Effect.flip);
          assert.equal(unselected._tag, "EnvironmentThemeNotSelectedError");
          assert.equal(
            (yield* themes.current).find((theme) => theme.id === "t00")?.name,
            "Shared Light",
          );
        }),
        { failSelect: () => failSelect },
      );
    },
  );
});
