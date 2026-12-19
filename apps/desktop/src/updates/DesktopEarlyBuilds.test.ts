// oxlint-disable effecttsgo/global-fetch -- electron-updater's provider takes a promise-based executor
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopEarlyBuilds from "./DesktopEarlyBuilds.ts";
import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";

type ProviderArgs = ConstructorParameters<typeof GenericProvider>;

const VERSION = "0.1.14-nightly.20261208.100094";
const ARCHIVE = `T3-Code-Fork-${VERSION}-arm64.zip`;
const NOTES = `## CCode

- **CCode:** The update button offers early builds

<details>
<summary>Full changelog</summary>

[Source](https://example.com/tree/abc)

</details>
`;
const MANIFEST = `version: ${VERSION}
files:
  - url: ${ARCHIVE}
    sha512: abc
    size: 7
path: ${ARCHIVE}
sha512: abc
releaseDate: '2026-12-08T09:58:49.206Z'
releaseNotes: ${JSON.stringify(NOTES)}
`;

const withHome = <A, E>(
  platform: NodeJS.Platform,
  use: (input: {
    readonly directory: string;
    readonly find: DesktopEarlyBuilds.DesktopEarlyBuilds["Service"]["find"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-early-builds-" });
    const directory = `${home}/early-builds`;
    yield* fileSystem.makeDirectory(directory);
    const layerEnvironment = DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/src",
      homeDirectory: home,
      platform,
      processArch: "arm64",
      appVersion: "0.1.14-nightly.20261208.100093",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/missing/resources",
      runningUnderArm64Translation: false,
    }).pipe(Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: home })));
    return yield* Effect.gen(function* () {
      const { find } = yield* DesktopEarlyBuilds.DesktopEarlyBuilds;
      return yield* use({ directory, find });
    }).pipe(Effect.provide(DesktopEarlyBuilds.layer.pipe(Layer.provide(layerEnvironment))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DesktopEarlyBuilds", () => {
  it.live("serves a delivered build with its notes to electron-updater", () =>
    withHome("darwin", ({ directory, find }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        assert.isTrue(Option.isNone(yield* find));

        yield* fileSystem.writeFileString(`${directory}/nightly-mac.yml`, MANIFEST);
        assert.isTrue(Option.isNone(yield* find), "a manifest without its archive is not a build");

        yield* fileSystem.writeFileString(`${directory}/${ARCHIVE}`, "archive");
        const build = Option.getOrThrow(yield* find);
        assert.equal(build.version, VERSION);

        const get = (url: string) => fetch(url).then((response) => response.text());
        const provider = new GenericProvider(
          { provider: "generic", url: build.feedUrl },
          { channel: "nightly", isAddNoCacheQuery: true } as unknown as ProviderArgs[1],
          {
            isUseMultipleRangeRequest: false,
            platform: "darwin",
            executor: {
              request: ({ path }: { readonly path: string }) =>
                get(new URL(path, build.feedUrl).href),
            },
          } as unknown as ProviderArgs[2],
        );
        const info = yield* Effect.promise(() => provider.getLatestVersion());
        assert.equal(info.version, VERSION);
        assert.deepEqual(
          normalizeDesktopUpdateReleaseNotes(
            info.releaseNotes,
            "0.1.14-nightly.20261208.100093",
            info.version,
            "nightly",
          )[0]?.items,
          ["**CCode:** The update button offers early builds"],
        );
        const [archive] = provider.resolveFiles(info);
        assert.equal(yield* Effect.promise(() => get(archive!.url.href)), "archive");
      }),
    ),
  );

  it.live("finds nothing on other platforms", () =>
    withHome("linux", ({ directory, find }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFileString(`${directory}/nightly-mac.yml`, MANIFEST);
        yield* fileSystem.writeFileString(`${directory}/${ARCHIVE}`, "archive");
        assert.isTrue(Option.isNone(yield* find));
      }),
    ),
  );
});
