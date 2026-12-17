import { describe, expect, it } from "vite-plus/test";

import { resolveComposerSendPresentation } from "./composerSendPresentation";

const idle = {
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.offersFollowUpChoice).toBe(false);
  });

  it("keeps Queue as a choice on a restart, but never offers it for an approval redirect", () => {
    const running = { ...idle, running: true, canSteer: true, followUpBehavior: "steer" } as const;
    expect(
      resolveComposerSendPresentation({
        ...running,
        leadAction: { label: "Interrupt and send", warning: "Interrupts" },
      }),
    ).toMatchObject({ label: "Interrupt and send", alternate: "queue" });
    expect(
      resolveComposerSendPresentation({
        ...running,
        leadAction: { label: "Decline and send", warning: "Declines", declinesApproval: true },
      }),
    ).toMatchObject({ label: "Decline and send", alternate: null, offersFollowUpChoice: false });
  });
});
