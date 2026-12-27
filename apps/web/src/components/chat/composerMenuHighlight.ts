export function resolveComposerMenuActiveItemId(input: {
  items: ReadonlyArray<{ id: string; type?: string }>;
  highlightedItemId: string | null;
  currentSearchKey: string | null;
  highlightedSearchKey: string | null;
}): string | null {
  if (input.items.length === 0) {
    return null;
  }

  if (
    input.currentSearchKey === input.highlightedSearchKey &&
    input.highlightedItemId &&
    input.items.some((item) => item.id === input.highlightedItemId)
  ) {
    return input.highlightedItemId;
  }

  // Return must never change a setting that nobody moved to.
  return input.items.find((item) => item.type !== "window-setup")?.id ?? null;
}
