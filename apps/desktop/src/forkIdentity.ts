import { desktopForkIdentityFor, DESKTOP_FORK_VARIANT } from "@t3tools/shared/desktopForkIdentity";

declare const __T3CODE_DESKTOP_FORK__: boolean | undefined;
declare const __T3CODE_DESKTOP_FORK_VARIANT__: string | undefined;

export const isDesktopForkBuild =
  typeof __T3CODE_DESKTOP_FORK__ !== "undefined" && __T3CODE_DESKTOP_FORK__;

export const isDesktopForkVariantBuild =
  isDesktopForkBuild &&
  typeof __T3CODE_DESKTOP_FORK_VARIANT__ !== "undefined" &&
  __T3CODE_DESKTOP_FORK_VARIANT__ === DESKTOP_FORK_VARIANT;

export const desktopForkIdentity = desktopForkIdentityFor(
  isDesktopForkVariantBuild ? DESKTOP_FORK_VARIANT : undefined,
);
