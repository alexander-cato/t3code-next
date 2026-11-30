import { describe, expect, it } from "vite-plus/test";

import { resolveServerBackedAppStageLabel } from "./branding.logic";

describe("resolveServerBackedAppStageLabel", () => {
  it("keeps the v2 fork label although its server runs a nightly version", () => {
    const primaryServerVersion = "0.1.14-nightly.20261128.5413";
    expect(
      resolveServerBackedAppStageLabel({ primaryServerVersion, fallbackStageLabel: "v2" }),
    ).toBe("v2");
    expect(
      resolveServerBackedAppStageLabel({ primaryServerVersion, fallbackStageLabel: "Beta" }),
    ).toBe("Nightly");
  });
});
