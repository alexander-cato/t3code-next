# IDE editor

The IDE editor opens workspace files in Monaco, the editor from VS Code, with problems, quick fixes, rename, go to definition, and a JavaScript debugger. It is off by default. Turn it on in **Settings → Appearance → IDE editor**, or switch any open file between the IDE editor and the standard editor from the file's toolbar.

The editor loads the first time you open a file with it on, so the first file takes a moment longer. It works in the desktop app and in the browser. The mobile app keeps its own file viewer.

## Editing and saving

Edits save automatically, as in the standard editor. Press `Cmd+S` (macOS) or `Ctrl+S` (Windows and Linux) to save right away. In a file editor this saves the file; the prompt stash shortcut still works everywhere else.

On a connection without write access, files open read-only. You can still read problems and jump to definitions.

## Language features

TypeScript, JavaScript, JSON, CSS, and HTML get diagnostics, completions, hover information, and quick fixes (the light bulb, or `Cmd+.` / `Ctrl+.`). The status bar under the editor counts errors and warnings; click it to list them and jump to one.

For TypeScript and JavaScript, the editor also loads the workspace files the open file imports with relative paths. This lets go to definition (`F12`, or `Cmd`/`Ctrl`+click) open the other file in T3 Code, and lets rename (`F2`) update both files. Some things are out of its view:

- Packages in `node_modules` and your `tsconfig.json` are not read, so "cannot find module" errors for packages are hidden rather than shown.
- Only direct imports load. A symbol defined two imports away resolves as unknown.

## Debugging JavaScript

Debugging runs the open `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, or `.cts` file with Node.js **on the host machine**, in the project folder. It needs `node` on the host's `PATH`, and the connection needs permission to run terminal commands. TypeScript files rely on Node's built-in type stripping (Node 22.6 or newer).

- Click in the gutter left of a line number, or press `F9`, to set a breakpoint.
- Press `F5` or choose **Debug** in the status bar to start. The debug panel opens under the file with the call stack, variables, and console output.
- While paused: `F5` continues, `F10` steps over, `F11` steps into, `Shift+F11` steps out, and `Shift+F5` stops. Type an expression under the console to evaluate it in the selected frame.
- The debugger also pauses on uncaught exceptions. When execution stops in another workspace file, that file opens at the paused line.

Closing the debug panel stops the script. If the connection to the host drops during a run, the script is stopped rather than restarted when the connection returns.
