import type * as Electron from "electron";

type Contents = Pick<Electron.WebContents, "on">;
type Window = Pick<Electron.BrowserWindow, "isVisible"> & {
  readonly webContents: Pick<Electron.WebContents, "opener">;
};

/**
 * Calls back whenever the page in `contents` is gone: reloaded, replaced, crashed or closed.
 * `will-navigate` is no use here. A reload never sends it, and a link the app opens elsewhere does.
 */
export function onPageGone(contents: Contents, gone: () => void): void {
  contents.on("did-navigate", gone);
  contents.on("render-process-gone", gone);
  contents.on("destroyed", gone);
}

/**
 * The answer to a question attached to `owner`, or null once that window closes. The question goes
 * with its window and may then never answer, which would leave every later one waiting.
 */
export async function askWhileOpen<T>(
  owner: Pick<Electron.BrowserWindow, "once" | "removeListener">,
  ask: () => Promise<T>,
): Promise<T | null> {
  const closed = Promise.withResolvers<null>();
  const close = () => closed.resolve(null);
  owner.once("closed", close);
  try {
    return await Promise.race([ask(), closed.promise]);
  } finally {
    owner.removeListener("closed", close);
  }
}

/** The focused window if a question there reaches the user: the main one, or a chat it popped out. */
export function windowToAskIn<W extends Window>(
  main: W,
  focused: W | null,
  contentsOf: (frame: Electron.WebFrameMain) => unknown,
): W | null {
  if (!focused?.isVisible()) return null;
  if (focused === main) return main;
  const { opener } = focused.webContents;
  return opener !== null && contentsOf(opener) === main.webContents ? focused : null;
}
