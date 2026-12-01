import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

/** Off, then the idle windows offered in Settings, in minutes. */
export const SIDE_CHAT_IDLE_EXPIRY_OPTIONS = [null, 30, 60, 240, 1440, 10080] as const;

export function sideChatIdleExpiryLabel(minutes: number | null, resolve: MessageResolver = m) {
  if (minutes === null) return resolve(msg("Never", { $context: "never archive idle side chats" }));
  if (minutes < 60) {
    return resolve(
      msg("{count, plural, one {{count} minute} other {{count} minutes}}", { count: minutes }),
    );
  }
  if (minutes < 1440) {
    return resolve(
      msg("{count, plural, one {{count} hour} other {{count} hours}}", { count: minutes / 60 }),
    );
  }
  return resolve(
    msg("{count, plural, one {{count} day} other {{count} days}}", { count: minutes / 1440 }),
  );
}
