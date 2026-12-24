import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import type { ModelEsque } from "./providerIconUtils";

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileProviderLocked(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<Pick<ModelEsque, "slug" | "name" | "shortName" | "subProvider">>;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return entry.models.find((candidate) => candidate.slug === model) ?? { slug: model, name: model };
}

/**
 * The model a next/previous shortcut moves to within the current provider instance, wrapping at
 * the ends. Legacy and unavailable models are skipped like the picker's main list skips them.
 */
export function steppedModelSlug(input: {
  readonly options: ReadonlyArray<{
    readonly slug: string;
    readonly isLegacy?: boolean | undefined;
    readonly isUnavailable?: boolean | undefined;
  }>;
  readonly currentSlug: string;
  readonly direction: 1 | -1;
  readonly isDisabled: (slug: string) => boolean;
}): string | null {
  const candidates = input.options.filter(
    (option) =>
      option.slug === input.currentSlug ||
      (!option.isLegacy && !option.isUnavailable && !input.isDisabled(option.slug)),
  );
  const index = candidates.findIndex((option) => option.slug === input.currentSlug);
  const count = candidates.length;
  const start = index === -1 ? (input.direction === 1 ? -1 : 0) : index;
  for (let step = 1; step <= count; step += 1) {
    const candidate = candidates[(((start + input.direction * step) % count) + count) % count];
    if (candidate && candidate.slug !== input.currentSlug) return candidate.slug;
  }
  return null;
}
