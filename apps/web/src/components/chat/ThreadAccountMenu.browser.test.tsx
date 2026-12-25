import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ThreadAccountMenu } from "./ThreadAccountMenu";

function account(name: string, usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name.toLowerCase()),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: name,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", label: "Max" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [{ slug: "sonnet", name: "Sonnet", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-12-01T00:00:00.000Z",
      windows: [
        { id: "session", kind: "session", label: "5h", usedPercent: 10 },
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent },
        { id: "other-model", kind: "other", label: "Opus", usedPercent: 100, modelIds: ["opus"] },
        { id: "seven_day_opus", kind: "weekly", label: "Weekly · Opus", usedPercent: 100 },
      ],
    },
  };
}

it("shows the tightest relevant window and switches to another named account", async () => {
  const entries = deriveProviderInstanceEntries([account("Personal", 83), account("Work", 25)]);
  const onSelect = vi.fn();
  await using _screen = await render(
    <ThreadAccountMenu
      active={entries[0]!}
      entries={entries}
      model="sonnet"
      disabled={false}
      restartsRun={true}
      onSelect={onSelect}
    />,
  );
  const menu = page.getByRole("button", { name: "Provider accounts and usage" });
  await expect.element(menu.getByText("83%", { exact: true })).toBeVisible();
  await menu.click();
  const work = page.getByRole("menuitem", { name: /Work/ });
  await expect.element(work.getByText("Max · 25% used · Weekly")).toBeVisible();
  await expect.element(work.getByText("Switch and restart current turn")).toBeVisible();
  await work.click();
  expect(onSelect).toHaveBeenCalledWith("work", "sonnet");
});
