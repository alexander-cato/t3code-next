import type * as MonacoModule from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

import { type MonacoNlsLocale, monacoNlsLocale } from "./monacoSupport";

export type Monaco = typeof MonacoModule;

// Vite needs a literal specifier per catalog to emit it as its own chunk.
const NLS_CATALOGS: Readonly<Record<MonacoNlsLocale, () => Promise<unknown>>> = {
  cs: () => import("monaco-editor/nls/lang/cs.js"),
  de: () => import("monaco-editor/nls/lang/de.js"),
  es: () => import("monaco-editor/nls/lang/es.js"),
  fr: () => import("monaco-editor/nls/lang/fr.js"),
  it: () => import("monaco-editor/nls/lang/it.js"),
  ja: () => import("monaco-editor/nls/lang/ja.js"),
  ko: () => import("monaco-editor/nls/lang/ko.js"),
  pl: () => import("monaco-editor/nls/lang/pl.js"),
  "pt-br": () => import("monaco-editor/nls/lang/pt-br.js"),
  ru: () => import("monaco-editor/nls/lang/ru.js"),
  tr: () => import("monaco-editor/nls/lang/tr.js"),
  "zh-cn": () => import("monaco-editor/nls/lang/zh-cn.js"),
  "zh-tw": () => import("monaco-editor/nls/lang/zh-tw.js"),
};

// Monaco sees only loaded workspace files, not packages or ambient types. Missing modules,
// missing JSX runtime types, and Node or test globals would otherwise flood the problems list.
const UNRESOLVABLE_WITHOUT_PACKAGES = [2307, 2792, 7016, 2875, 7026, 2580, 2591, 2582, 2593];

type EditorNavigation = (resource: MonacoModule.Uri, line: number | null) => boolean;
const navigations = new WeakMap<MonacoModule.editor.ICodeEditor, EditorNavigation>();

/** Go to definition in another file asks T3 Code to open it instead of swapping the model. */
export function registerEditorNavigation(
  editor: MonacoModule.editor.ICodeEditor,
  navigate: EditorNavigation,
): () => void {
  navigations.set(editor, navigate);
  return () => {
    if (navigations.get(editor) === navigate) navigations.delete(editor);
  };
}

function configure(monaco: Monaco): void {
  const { typescript } = monaco;
  const compilerOptions: MonacoModule.typescript.CompilerOptions = {
    target: typescript.ScriptTarget.ESNext,
    module: typescript.ModuleKind.ESNext,
    moduleResolution: typescript.ModuleResolutionKind.NodeJs,
    jsx: typescript.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
    allowImportingTsExtensions: true,
    allowSyntheticDefaultImports: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    isolatedModules: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const diagnosticsOptions = {
    noSemanticValidation: false,
    noSyntaxValidation: false,
    // Imported files load only to inform the open one; checking them too is wasted work.
    onlyVisible: true,
    diagnosticCodesToIgnore: UNRESOLVABLE_WITHOUT_PACKAGES,
  };
  typescript.typescriptDefaults.setCompilerOptions(compilerOptions);
  typescript.typescriptDefaults.setDiagnosticsOptions(diagnosticsOptions);
  typescript.javascriptDefaults.setCompilerOptions({ ...compilerOptions, checkJs: false });
  typescript.javascriptDefaults.setDiagnosticsOptions(diagnosticsOptions);
  // Imported files are models no editor shows; the worker must still see them.
  typescript.typescriptDefaults.setEagerModelSync(true);
  typescript.javascriptDefaults.setEagerModelSync(true);

  monaco.editor.registerEditorOpener({
    openCodeEditor: (source, resource, selectionOrPosition) => {
      const navigate = navigations.get(source);
      if (!navigate) return false;
      const line =
        selectionOrPosition === undefined
          ? null
          : "startLineNumber" in selectionOrPosition
            ? selectionOrPosition.startLineNumber
            : selectionOrPosition.lineNumber;
      return navigate(resource, line);
    },
  });
}

/**
 * Monaco checks a file when it opens or changes, so imports that load later leave its problems
 * stale. Reapplying the options rechecks every open file (and restarts the TypeScript worker).
 */
export function recheckScripts(monaco: Monaco): void {
  for (const defaults of [
    monaco.typescript.typescriptDefaults,
    monaco.typescript.javascriptDefaults,
  ]) {
    defaults.setDiagnosticsOptions(defaults.getDiagnosticsOptions());
  }
}

declare global {
  // Monaco's message catalogs install these before its modules evaluate.
  var _VSCODE_NLS_LANGUAGE: string | undefined;
}

let loading: Promise<Monaco> | null = null;

/**
 * Loads Monaco once per page. Its UI language is fixed when its modules evaluate, so a later
 * language switch takes effect after a reload.
 */
export function loadMonaco(locale: string | undefined): Promise<Monaco> {
  loading ??= (async () => {
    globalThis.MonacoEnvironment = {
      getWorker: (_workerId, label) => {
        if (label === "typescript" || label === "javascript") return new TsWorker();
        if (label === "json") return new JsonWorker();
        if (label === "css" || label === "scss" || label === "less") return new CssWorker();
        if (label === "html" || label === "handlebars" || label === "razor")
          return new HtmlWorker();
        return new EditorWorker();
      },
    };
    const nlsLocale = monacoNlsLocale(locale);
    if (nlsLocale !== null) {
      globalThis._VSCODE_NLS_LANGUAGE = nlsLocale;
      await NLS_CATALOGS[nlsLocale]();
    }
    const monaco = await import("monaco-editor");
    configure(monaco);
    return monaco;
  })();
  // A failed chunk load (offline, deploy in between) must not stick for the page's lifetime.
  loading.catch(() => {
    loading = null;
  });
  return loading;
}
