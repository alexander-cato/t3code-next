import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { sourceDigest } from "./SandboxApiHttp.ts";
import * as SandboxSource from "./SandboxSource.ts";

const layer = SandboxSource.layer.pipe(
  Layer.provide(HandoffGit.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "SandboxSource.test",
        command: "git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      }),
    ),
    Effect.map(({ stdout }) => stdout.trim()),
  );

/** A pushed commit with `kept.txt`, `edited.txt` and `vendor/big.txt`, checked out. */
const checkout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sandbox-source-" });
  const cwd = path.join(root, "app");
  yield* git(root, "init", "--quiet", "--bare", "--initial-branch=main", "origin.git");
  yield* git(root, "init", "--quiet", "--initial-branch=main", cwd);
  const write = Effect.fnUntraced(function* (name: string, text: string) {
    yield* fileSystem.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, name), text);
  });
  yield* write("kept.txt", "kept\n");
  yield* write("edited.txt", "before\n");
  yield* write("vendor/big.txt", "big\n");
  yield* write(".gitignore", "ignored.txt\n");
  yield* git(cwd, "add", ".");
  yield* git(cwd, "commit", "--quiet", "-m", "start");
  yield* git(cwd, "remote", "add", "origin", path.join(root, "origin.git"));
  yield* git(cwd, "push", "--quiet", "-u", "origin", "main");
  const freeze = (options: {
    readonly include?: ReadonlyArray<string>;
    readonly leaveOut?: ReadonlyArray<string>;
    readonly history?: boolean;
  }) =>
    SandboxSource.SandboxSource.pipe(
      Effect.flatMap((sources) =>
        sources.freeze({ cwd, id: "sandbox-test", include: [], leaveOut: [], ...options }),
      ),
    );
  return { cwd, root, write, freeze };
});

it("the source digest is the one CCloud's API document works out", () => {
  expect(
    sourceDigest([
      {
        path: "run.sh",
        mode: "100755",
        size: 10,
        sha256: "a8076d3d28d21e02012b20eaf7dbf75409a6277134439025f282e368e3305abf",
      },
      {
        path: "link",
        mode: "120000",
        size: 5,
        sha256: "18b7cb099a9ea3f50ba899b5ba81e0d377a5f3b16f8f6eeb8b3e58cd4692b993",
      },
      {
        path: "a.txt",
        mode: "100644",
        size: 6,
        sha256: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
      },
    ]),
  ).toBe("80ef0a08fc55ebdfbf726c386497af8379386656b56f8fcae56cd00f78a3e2fa");
});

it.layer(layer)("SandboxSource", (it) => {
  it.effect("sends staged, unstaged and named new files, and stops on any other", () =>
    Effect.gen(function* () {
      const { cwd, write, freeze } = yield* checkout;
      yield* write("staged.txt", "staged\n");
      yield* git(cwd, "add", "staged.txt");
      yield* write("edited.txt", "after\n");
      yield* write("new.txt", "new\n");
      yield* write("ignored.txt", "ignored\n");

      expect(yield* freeze({}).pipe(Effect.flip)).toMatchObject({
        reason: "untracked",
        paths: ["new.txt"],
      });
      expect(
        (yield* freeze({ include: ["new.txt", "ignored.txt"] }).pipe(Effect.flip)).reason,
      ).toBe("ignored");

      const frozen = yield* freeze({ include: ["new.txt"], leaveOut: ["vendor"] });
      expect(frozen).toMatchObject({ edited: true, newFiles: ["new.txt"], leftOut: ["vendor/"] });
      const contents = yield* (yield* SandboxSource.SandboxSource).read(
        frozen.topLevel,
        frozen.files,
      );
      expect(
        Object.fromEntries(
          frozen.files.map(({ path }, index) => [
            path,
            Buffer.from(contents[index]!.bytes).toString("utf8"),
          ]),
        ),
      ).toEqual({
        ".gitignore": "ignored.txt\n",
        "edited.txt": "after\n",
        "kept.txt": "kept\n",
        "new.txt": "new\n",
        "staged.txt": "staged\n",
      });
    }),
  );

  // Root can read everything.
  it.effect.skipIf(process.getuid === undefined || process.getuid() === 0)(
    "a folder it cannot read is not sent as it was before",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { cwd, write, freeze } = yield* checkout;
        yield* write("vendor/big.txt", "edited\n");
        yield* Effect.acquireRelease(fileSystem.chmod(`${cwd}/vendor`, 0o000), () =>
          fileSystem.chmod(`${cwd}/vendor`, 0o755).pipe(Effect.orDie),
        );
        const refused = yield* freeze({}).pipe(Effect.flip);
        expect(refused.reason).toBe("git");
        expect(refused.message).toContain("vendor");
        expect((yield* freeze({ leaveOut: ["vendor"] })).leftOut).toEqual(["vendor/"]);
      }),
  );

  it.effect("refuses a key in any file it sends, pushed or not", () =>
    Effect.gen(function* () {
      const { cwd, write, freeze } = yield* checkout;
      const key = `ghp_${"a1B2".repeat(9)}`;
      yield* write("edited.txt", `token = ${key}\n`);
      const refused = yield* freeze({}).pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "secret", paths: ["edited.txt"] });
      expect(refused.message).not.toContain(key);

      const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
      const body = "Ab1+".repeat(16);
      for (const gap of ["\n\n", "\n"]) {
        yield* write(
          "edited.txt",
          `${header}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,00${gap}${body}\n`,
        );
        expect((yield* freeze({}).pipe(Effect.flip)).paths).toEqual(["edited.txt"]);
      }

      // No key, and no exponential scan either.
      yield* write("edited.txt", `${header}Version:${"[Comment:".repeat(60)}\n`);
      yield* write("account.json", JSON.stringify({ private_key: `${header}\n${body}` }));
      yield* git(cwd, "add", ".");
      yield* git(cwd, "commit", "--quiet", "-m", "account");
      yield* git(cwd, "push", "--quiet", "origin", "main");
      expect(yield* freeze({}).pipe(Effect.flip)).toMatchObject({
        reason: "secret",
        paths: ["account.json"],
      });

      // The branch removed it, but the state it is compared with still has it.
      yield* git(cwd, "switch", "--quiet", "-c", "feature");
      yield* git(cwd, "rm", "--quiet", "account.json");
      yield* git(cwd, "commit", "--quiet", "-m", "remove it");
      expect((yield* freeze({ history: true }).pipe(Effect.flip)).paths).toEqual(["account.json"]);
      const frozen = yield* freeze({ history: true, leaveOut: ["account.json"] });
      expect(frozen.leftOut).toEqual(["account.json"]);
    }),
  );

  it.effect("a secret only a local commit holds is not sent", () =>
    Effect.gen(function* () {
      const { cwd, write, freeze } = yield* checkout;
      yield* write(".env", "DB_PASSWORD=hunter2\n");
      yield* git(cwd, "add", ".");
      yield* git(cwd, "commit", "--quiet", "-m", "oops");
      const secret = yield* git(cwd, "rev-parse", "HEAD:.env");
      yield* git(cwd, "rm", "--quiet", "--cached", ".env");
      yield* write(".gitignore", "ignored.txt\n.env\n");
      yield* git(cwd, "commit", "--quiet", "-am", "ignore it");

      const { files } = yield* freeze({ history: true });
      expect(files.map(({ path }) => path)).toContain(".git/HEAD");
      expect(files.map(({ oid }) => oid)).not.toContain(secret);
    }),
  );

  it.effect("a project below the checkout's top names its own paths and runs there", () =>
    Effect.gen(function* () {
      const { cwd, write } = yield* checkout;
      yield* write("packages/app/kept.txt", "kept\n");
      yield* git(cwd, "add", ".");
      yield* write("packages/app/new.txt", "new\n");
      yield* write("beside.txt", "beside\n");
      const path = yield* Path.Path;
      const sources = yield* SandboxSource.SandboxSource;
      const frozen = yield* sources.freeze({
        cwd: path.join(cwd, "packages/app"),
        id: "sandbox-test",
        include: ["new.txt"],
        leaveOut: ["../../beside.txt"],
      });
      expect(frozen).toMatchObject({
        dir: "packages/app",
        newFiles: ["packages/app/new.txt"],
        leftOutNew: ["beside.txt"],
      });
    }),
  );

  it.effect("the sent history lets Git compare the edits with the main branch", () =>
    Effect.gen(function* () {
      const { cwd, root, write, freeze } = yield* checkout;
      yield* git(cwd, "switch", "--quiet", "-c", "feature");
      yield* write("staged.txt", "committed\n");
      yield* git(cwd, "add", ".");
      yield* git(cwd, "commit", "--quiet", "-m", "feature");
      yield* write("edited.txt", "after\n");

      const frozen = yield* freeze({ history: true, leaveOut: ["vendor"] });
      const contents = yield* (yield* SandboxSource.SandboxSource).read(
        frozen.topLevel,
        frozen.files,
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const box = path.join(root, "box");
      yield* Effect.forEach(frozen.files, (file, index) =>
        fileSystem
          .makeDirectory(path.dirname(path.join(box, file.path)), { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFile(path.join(box, file.path), contents[index]!.bytes)),
          ),
      );
      expect(yield* git(box, "diff", "--name-only", "origin/main...HEAD")).toBe(
        "edited.txt\nstaged.txt",
      );
      expect(yield* git(box, "status", "--porcelain")).toBe("");
      expect(yield* git(box, "log", "--format=%s")).toBe("snapshot\nbase");
    }),
  );
});
