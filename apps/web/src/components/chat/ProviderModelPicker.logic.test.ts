import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { retainedModelWhileProviderLocked, steppedModelSlug } from "./ProviderModelPicker.logic";

const claude = ProviderDriverKind.make("claudeAgent");
const opus = { slug: "claude-opus-5-5", name: "Claude Opus 5.5", shortName: "Opus 5.5" };
const sonnet = { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", shortName: "Sonnet 5.5" };
const retained = (enabled: boolean, isAvailable: boolean, models = [sonnet, opus]) =>
  retainedModelWhileProviderLocked({ driverKind: claude, enabled, isAvailable, models }, opus.slug);

describe("retainedModelWhileProviderLocked", () => {
  it("shows a hidden saved model while its provider cannot run", () => {
    expect(retained(false, true)).toBe(opus);
    expect(retained(true, false)).toBe(opus);
    expect(retained(false, true, [sonnet])).toEqual({ slug: opus.slug, name: opus.slug });
    expect(retained(true, true)).toBeUndefined();
    expect(retainedModelWhileProviderLocked(null, opus.slug)).toBeUndefined();
  });
});

describe("steppedModelSlug", () => {
  const options = [
    { slug: "a" },
    { slug: "old", isLegacy: true },
    { slug: "b" },
    { slug: "gone", isUnavailable: true },
    { slug: "c" },
  ];
  const step = (currentSlug: string, direction: 1 | -1, disabled: ReadonlyArray<string> = []) =>
    steppedModelSlug({
      options,
      currentSlug,
      direction,
      isDisabled: (slug) => disabled.includes(slug),
    });

  it("moves to the neighbouring pickable model and wraps at the ends", () => {
    expect(step("a", 1)).toBe("b");
    expect(step("c", 1)).toBe("a");
    expect(step("a", -1)).toBe("c");
    expect(step("b", 1, ["c"])).toBe("a");
  });

  it("steps out of a legacy or unknown current model", () => {
    expect(step("old", 1)).toBe("b");
    expect(step("old", -1)).toBe("a");
    expect(step("custom", 1)).toBe("a");
    expect(step("custom", -1)).toBe("c");
  });

  it("returns null when no other model can be picked", () => {
    expect(step("a", 1, ["b", "c"])).toBeNull();
  });
});
