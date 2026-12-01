// Only baseName carries the CCode name. The other identifiers predate it and locate existing
// installs, data and update feeds, so renaming them would orphan users' data.
export const desktopForkIdentity = {
  appId: "com.alexandercato.t3code.fork",
  baseName: "CCode",
  homeDirectoryName: ".t3-fork",
  profileName: "t3code-fork",
  scheme: "t3code-fork",
  updateRepository: "alexander-cato/t3code-next",
} as const;

/** "v2" is a locally built fork that installs beside the released one without sharing its data. */
export const DESKTOP_FORK_VARIANT = "v2";

export function desktopForkIdentityFor(variant: string | undefined) {
  if (variant !== DESKTOP_FORK_VARIANT) return desktopForkIdentity;
  return {
    ...desktopForkIdentity,
    appId: `${desktopForkIdentity.appId}.v2`,
    homeDirectoryName: `${desktopForkIdentity.homeDirectoryName}-v2`,
    profileName: `${desktopForkIdentity.profileName}-v2`,
    scheme: `${desktopForkIdentity.scheme}-v2`,
  };
}
