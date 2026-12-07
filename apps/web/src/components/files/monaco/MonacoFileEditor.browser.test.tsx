import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Suspense } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../../test/render";

const UTIL_SOURCE = "export function helper(): number {\n  return 1;\n}\n";

// Imported files come from the workspace RPCs, which have no server here; hand back the model.
vi.mock(import("./relatedModels"), async () => {
  const { acquireWorkspaceModel } = await import("./monacoModels");
  return {
    loadRelatedModels: async (monaco, target, specifiers) =>
      specifiers.includes("./util")
        ? [acquireWorkspaceModel(monaco, { ...target, relativePath: "util.ts" }, UTIL_SOURCE)]
        : [],
  };
});

vi.mock(import("../fileSaveSessions"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, flushFileSaveSession: vi.fn(original.flushFileSaveSession) };
});

import { useRightPanelStore } from "~/rightPanelStore";
import { flushFileSaveSession } from "../fileSaveSessions";
import { getProjectFileContents } from "../projectFilesQueryState";
import { useJsDebuggerStore } from "./jsDebuggerStore";
import { loadMonaco } from "./loadMonaco";
import MonacoFileEditor from "./MonacoFileEditor";

const environmentId = EnvironmentId.make("monaco-editor-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
const MAIN_SOURCE = 'import { helper } from "./util";\nconst value: string = helper();\n';

// Vite transforms Monaco and its 9 MB TypeScript worker on first use, which can outlast a test on
// a busy CI runner. Load both while this file imports; the editor's workers then start from cache.
const warmMonaco = await loadMonaco("en");
const warmModel = warmMonaco.editor.createModel("", "typescript");
// Rejects until the model above has registered TypeScript.
const warmWorkerFor = await vi.waitFor(() => warmMonaco.typescript.getTypeScriptWorker(), {
  timeout: 10_000,
});
const warmWorker = await warmWorkerFor(warmModel.uri);
await warmWorker.getSemanticDiagnostics(warmModel.uri.toString());
warmModel.dispose();

async function renderEditor(cwd: string) {
  const openFile = vi.fn();
  useRightPanelStore.setState({ openFile });
  const screen = await render(
    <div className="flex h-120 w-200 flex-col">
      <Suspense fallback={<p>loading</p>}>
        <MonacoFileEditor
          environmentId={environmentId}
          cwd={cwd}
          relativePath="main.ts"
          threadRef={threadRef}
          contents={MAIN_SOURCE}
          readOnly={false}
          canDebug
          resolvedTheme="light"
          wordWrap={false}
          revealLine={null}
          revealRequestId={0}
          onPendingChange={() => {}}
          onFocusChange={() => {}}
        />
      </Suspense>
    </div>,
  );
  const monaco = await loadMonaco("en");
  const editor = await vi.waitFor(
    () => {
      const found = monaco.editor
        .getEditors()
        .find((candidate) => screen.container.contains(candidate.getContainerDomNode()));
      expect(found).toBeDefined();
      return found!;
    },
    { timeout: 10_000 },
  );
  return { screen, monaco, editor, openFile };
}

describe("MonacoFileEditor", () => {
  it("reports cross-file type errors and lists them as problems", async () => {
    const { screen, editor } = await renderEditor("/workspace/problems");
    await using _ = screen;
    const status = screen.getByRole("button", { name: /1 error, 0 warnings/ });
    await expect.element(status, { timeout: 10_000 }).toBeVisible();

    await status.click();
    const problem = screen.getByRole("button", { name: /not assignable to type 'string'/ });
    await expect.element(problem).toBeVisible();
    await problem.click();
    expect(editor.getPosition()?.lineNumber).toBe(2);
  });

  it("opens another file's definition in T3 Code and renames across files", async () => {
    const cwd = "/workspace/navigation";
    const { screen, monaco, editor, openFile } = await renderEditor(cwd);
    await using _ = screen;
    await expect
      .element(screen.getByRole("button", { name: /1 error/ }), { timeout: 10_000 })
      .toBeVisible();

    editor.setPosition({ lineNumber: 2, column: 24 });
    // Go to definition is a command, not an editor action.
    editor.trigger("test", "editor.action.revealDefinition", null);
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledWith(threadRef, "util.ts", 1));

    // Rename finds the symbol in both files; Monaco applies those edits to both models.
    const mainModel = editor.getModel()!;
    const utilModel = monaco.editor
      .getModels()
      .find((model) => model.uri.path.endsWith(`${cwd}/util.ts`))!;
    const worker = await (await monaco.typescript.getTypeScriptWorker())(mainModel.uri);
    const locations = await worker.findRenameLocations(
      mainModel.uri.toString(),
      mainModel.getOffsetAt({ lineNumber: 2, column: 24 }),
      false,
      false,
      false,
    );
    expect(new Set(locations?.map((location: { fileName: string }) => location.fileName))).toEqual(
      new Set([mainModel.uri.toString(), utilModel.uri.toString()]),
    );

    // An edit to the imported file's model saves that file, not the open one.
    utilModel.pushEditOperations(
      [],
      [{ range: new monaco.Range(1, 17, 1, 23), text: "assist" }],
      () => null,
    );
    expect(getProjectFileContents(environmentId, cwd, "util.ts")).toContain("function assist()");
    expect(getProjectFileContents(environmentId, cwd, "main.ts")).toBeUndefined();
  });

  it("saves typed edits, writes now on Mod+S, and toggles breakpoints", async () => {
    const cwd = "/workspace/editing";
    const { screen, editor } = await renderEditor(cwd);
    await using _ = screen;
    editor.focus();
    editor.setPosition({ lineNumber: 3, column: 1 });
    await userEvent.keyboard("// typed");
    await vi.waitFor(() =>
      expect(getProjectFileContents(environmentId, cwd, "main.ts")).toContain("// typed"),
    );

    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
    expect(flushFileSaveSession).toHaveBeenCalledWith({
      environmentId,
      cwd,
      relativePath: "main.ts",
    });

    editor.setPosition({ lineNumber: 2, column: 1 });
    await editor.getAction("t3.debug.toggleBreakpoint")!.run();
    const workspaceBreakpoints = () =>
      Object.values(useJsDebuggerStore.getState().breakpoints)[0]?.["main.ts"];
    expect(workspaceBreakpoints()).toEqual([2]);
    await vi.waitFor(() =>
      expect(screen.container.querySelector(".t3-monaco-breakpoint")).not.toBeNull(),
    );

    // A line inserted above moves the breakpoint with its code.
    editor.setPosition({ lineNumber: 1, column: 1 });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(workspaceBreakpoints()).toEqual([3]));
  });
});
