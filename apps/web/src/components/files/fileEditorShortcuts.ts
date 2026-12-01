import { isMacPlatform } from "@t3tools/shared/keybindingMatching";

/** Marks a file editor so window-level shortcuts leave its keys to it. */
const FILE_EDITOR_ATTRIBUTE = "data-file-editor";

export function isInFileEditor(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`[${FILE_EDITOR_ATTRIBUTE}]`) !== null;
}

interface ShortcutEvent {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

export function isSaveShortcut(event: ShortcutEvent, platform = navigator.platform): boolean {
  const mod = isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  return mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s";
}
