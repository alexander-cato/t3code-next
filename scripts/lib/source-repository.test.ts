// oxlint-disable effecttsgo/node-builtin-import -- Writes a workflow event file for a synchronous build helper.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { resolveSourceRepository } from "./source-repository.ts";

it("records only a public github.com repository that the build names", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "source-repository-"));
  try {
    const workflow = (repository: { full_name: string; private?: boolean }) => {
      const path = NodePath.join(root, "event.json");
      NodeFS.writeFileSync(path, JSON.stringify({ repository }));
      return {
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "team/app",
        GITHUB_EVENT_PATH: path,
      };
    };
    const open = { full_name: "team/app", private: false };
    expect(resolveSourceRepository(workflow(open))).toBe("https://github.com/team/app");
    expect(resolveSourceRepository({ T3CODE_SOURCE_REPOSITORY: "me/app" })).toBe(
      "https://github.com/me/app",
    );
    expect(resolveSourceRepository({ T3CODE_DESKTOP_FORK: "true" })).toBe(
      "https://github.com/alexander-cato/t3code-next",
    );
    for (const env of [
      {},
      { T3CODE_DESKTOP_UPDATE_REPOSITORY: "me/releases" },
      { ...workflow(open), T3CODE_SOURCE_REPOSITORY: "me/app; rm -rf ." },
      { ...workflow(open), T3CODE_SOURCE_REPOSITORY: "../app" },
      { ...workflow(open), GITHUB_SERVER_URL: "https://git.example.com" },
      { ...workflow(open), GITHUB_EVENT_PATH: undefined },
      { ...workflow({ ...open, private: true }) },
    ]) {
      expect(resolveSourceRepository(env)).toBeUndefined();
    }
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
