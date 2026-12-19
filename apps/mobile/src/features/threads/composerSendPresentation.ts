import type { OrchestratorFollowUp } from "@t3tools/client-runtime/state/thread-workflows";
import {
  alternateComposerDispatchAction,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { mSource, msg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

import type { FollowUpBehavior } from "../../lib/followUpBehavior";

export interface ComposerSendPresentation {
  readonly label: string;
  readonly leadAction?: OrchestratorFollowUp | null;
  readonly icon:
    | "arrow.up"
    | "tray.and.arrow.up"
    | "checkmark"
    | "list.number"
    | "arrow.turn.left.up";
  readonly action: ActiveTurnComposerAction | null;
  readonly alternate: ActiveTurnComposerAction | null;
  readonly offersFollowUpChoice: boolean;
}

const ACTION_LABEL: Record<ActiveTurnComposerAction, string | Msg> = {
  queue: msg({ context: "verb, sends the message after the current turn" })`Queue`,
  steer: msg({ context: "verb, sends the message into the running turn" })`Steer`,
  restart: msg({ context: "verb, restarts the turn with the message" })`Restart`,
};

export function resolveComposerSendPresentation(
  input: {
    readonly editingQueuedMessage: boolean;
    readonly running: boolean;
    readonly canSteer: boolean;
    readonly leadAction?: OrchestratorFollowUp | null;
    readonly followUpBehavior: FollowUpBehavior;
    readonly deliveryDeferred: boolean;
  },
  resolve: MessageResolver = mSource,
): ComposerSendPresentation {
  if (input.editingQueuedMessage) {
    return {
      label: resolve(msg("Update queued message")),
      icon: "checkmark",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  if (!input.running) {
    return {
      label: input.deliveryDeferred
        ? resolve(ACTION_LABEL.queue)
        : resolve(msg({ context: "verb, sends the message" })`Send`),
      icon: input.deliveryDeferred ? "tray.and.arrow.up" : "arrow.up",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  const choice = input.canSteer && !input.leadAction?.declinesApproval;
  const action: ActiveTurnComposerAction = input.leadAction?.declinesApproval
    ? "steer"
    : input.canSteer
      ? input.followUpBehavior
      : "queue";
  const alternate = alternateComposerDispatchAction(action);
  return {
    ...(input.leadAction && { leadAction: input.leadAction }),
    label:
      action === "steer" && input.leadAction
        ? input.leadAction.label
        : resolve(ACTION_LABEL[action]),
    icon:
      action === "steer"
        ? input.leadAction?.warning === null
          ? "arrow.up"
          : "arrow.turn.left.up"
        : "list.number",
    action,
    alternate: choice ? alternate : null,
    offersFollowUpChoice: choice,
  };
}
