import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  buildTextGeneratorRows,
  selectTextGenerator,
  textGeneratorDetail,
  nextTextGeneratorId,
} from "./textGenerators.ts";

describe("nextTextGeneratorId", () => {
  it("skips ids that would make a selection name another target", () => {
    const settings = {
      providerInstances: {
        [ProviderInstanceId.make("openai")]: { driver: ProviderDriverKind.make("codex") },
      },
      textGenerators: {
        [ProviderInstanceId.make("openai-2")]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const providers = [{ instanceId: ProviderInstanceId.make("openai-3") }];

    expect(nextTextGeneratorId("openai", settings, providers)).toBe("openai-4");
    // A driver's default instance id is taken even before it has a snapshot or config.
    expect(nextTextGeneratorId("cursor", settings, [])).toBe("cursor-2");
    expect(nextTextGeneratorId("openrouter", settings, providers)).toBe("openrouter");
  });
});

it("keeps a duplicate generator's identity across renames and removals on other machines", () => {
  const environment = (
    label: string,
    generators: Record<string, string>,
  ): ProvidersEnvironment => ({
    environmentId: EnvironmentId.make(label),
    label,
    machine: "server",
    online: true,
    providers: [],
    canManage: true,
    canWriteSettings: true,
    config: {
      settings: {
        textGenerators: Object.fromEntries(
          Object.entries(generators).map(([id, name]) => [
            id,
            {
              kind: "openaiCompatible",
              baseUrl: "https://example.test",
              label: name,
              enabled: true,
              apiKey: "",
            },
          ]),
        ),
      },
    } as ProvidersEnvironment["config"],
  });
  const a = environment("A", { a1: "Work", a2: "Work" });
  const b = environment("B", { b1: "Work" });
  const selection = selectTextGenerator(buildTextGeneratorRows([b, a])[0]!);
  const renamed = environment("A", { a1: "Renamed", a2: "Work" });
  const ids = (machines: ProvidersEnvironment[]) =>
    textGeneratorDetail(machines, selection)?.cells.map((cell) => cell.id);
  expect(ids([b, renamed])).toEqual(["b1"]);
  expect(ids([renamed])).toEqual(["a1"]);
  expect(ids([b, environment("A", { a2: "Work" })])).toEqual(["b1"]);
  expect(ids([environment("A", { a2: "Work" })])).toBeUndefined();
});
