import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

type RequestTimelineDestination = ScopedThreadRef | "popout" | null;

export interface RequestTimelineJump {
  readonly threadKey: string;
  readonly destinationKey: string | null;
  readonly itemId: TurnItemId;
  readonly expiresAt: number;
}

export const useRequestTimelineJump = create<{ readonly pending: RequestTimelineJump | null }>()(
  () => ({ pending: null }),
);

export function requestTimelineDestinationKey(destination: RequestTimelineDestination) {
  return destination === null || destination === "popout"
    ? destination
    : scopedThreadKey(destination);
}

export function jumpToRequestItem(
  ref: ScopedThreadRef,
  itemId: TurnItemId,
  destination: RequestTimelineDestination,
) {
  useRequestTimelineJump.setState({
    pending: {
      threadKey: scopedThreadKey(ref),
      destinationKey: requestTimelineDestinationKey(destination),
      itemId,
      expiresAt: Date.now() + 30_000,
    },
  });
}

export function finishRequestTimelineJump(jump: RequestTimelineJump) {
  useRequestTimelineJump.setState((state) => (state.pending === jump ? { pending: null } : state));
}

export function moveRequestTimelineJumpToPopout(
  ref: ScopedThreadRef,
  panelHost: ScopedThreadRef | null,
) {
  const threadKey = scopedThreadKey(ref);
  const destinationKey = requestTimelineDestinationKey(panelHost);
  useRequestTimelineJump.setState((state) => {
    const { pending } = state;
    if (pending?.threadKey !== threadKey || pending.destinationKey !== destinationKey) return state;
    return {
      pending: pending.expiresAt > Date.now() ? { ...pending, destinationKey: "popout" } : null,
    };
  });
}
