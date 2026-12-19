import { mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

/** Off, then the idle windows offered in Settings, in minutes. */
export const SIDE_CHAT_IDLE_EXPIRY_OPTIONS = [null, 30, 60, 240, 1440, 10080] as const;

export function sideChatIdleExpiryLabel(
  minutes: number | null,
  resolve: MessageResolver = mSource,
) {
  if (minutes === null) return resolve(msg({ context: "never archive idle side chats" })`Never`);
  if (minutes < 60) {
    return resolve(
      msg`${plural({ count: minutes }, { one: part`${{ count: minutes }} minute`, other: part`${{ count: minutes }} minutes` })}`,
    );
  }
  if (minutes < 1440) {
    return resolve(
      msg`${plural({ count: minutes / 60 }, { one: part`${{ count: minutes / 60 }} hour`, other: part`${{ count: minutes / 60 }} hours` })}`,
    );
  }
  return resolve(
    msg`${plural({ count: minutes / 1440 }, { one: part`${{ count: minutes / 1440 }} day`, other: part`${{ count: minutes / 1440 }} days` })}`,
  );
}
