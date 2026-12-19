import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { signOutOidc, startOidcSignIn, useOidcSnapshot } from "./oidcAuth";
import { cloudAuthProvider } from "./publicConfig";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: { readonly onClose: () => void }) {
  return cloudAuthProvider() === "oidc" ? (
    <OidcAccountView onClose={props.onClose} />
  ) : (
    <ClerkAccountView onClose={props.onClose} />
  );
}

/** OIDC accounts sign in through the system browser; there is no native profile UI. */
function OidcAccountView(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const snapshot = useOidcSnapshot();
  const { onClose } = props;
  const [pending, setPending] = useState(false);
  const run = (action: () => Promise<void>) => {
    setPending(true);
    void action().finally(() => setPending(false));
  };
  const loaded = snapshot._tag !== "Loading";
  const signedOut = snapshot._tag === "SignedOut";
  const [shownSignedOut, setShownSignedOut] = useState<boolean | null>(null);
  if (loaded && shownSignedOut === null) setShownSignedOut(signedOut);
  // Switching accounts signs out on the way, so the sheet waits for the whole action.
  const finished = !pending && loaded && shownSignedOut !== null && signedOut !== shownSignedOut;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when the OIDC session reports a finished sign-in or sign-out
  useEffect(() => {
    if (finished) onClose();
  }, [finished, onClose]);

  const closeButton = (
    <View collapsable={false} className="items-end px-3" style={{ paddingTop: insets.top + 8 }}>
      <Button label={gt`Close`} tone="text" onPress={onClose} />
    </View>
  );

  if (!loaded) {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        {closeButton}
      </View>
    );
  }

  if (signedOut) {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        {closeButton}
        <View collapsable={false} className="gap-4 px-5 pt-3">
          <Text className="text-sm leading-normal text-foreground-muted">
            {gt`Sign in to your T3 account to set up ${{ product: "T3 Connect" }}.`}
          </Text>
          <Button
            label={gt`Sign in`}
            tone="primary"
            disabled={pending}
            onPress={() => run(() => startOidcSignIn())}
          />
        </View>
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      {closeButton}
      <T3ConnectProfilePage />
      <View
        collapsable={false}
        className="gap-2 px-5 pt-3"
        style={{ paddingBottom: Math.max(insets.bottom, 18) }}
      >
        {snapshot.email || snapshot.name ? (
          <Text className="text-center text-sm text-foreground-muted">
            {snapshot.email ?? snapshot.name}
          </Text>
        ) : null}
        <Button
          label={gt`Use another account`}
          tone="text"
          disabled={pending}
          onPress={() =>
            run(async () => {
              await signOutOidc();
              await startOidcSignIn({ switchAccount: true });
            })
          }
        />
        <Button
          label={gt`Sign out`}
          tone="text"
          disabled={pending}
          onPress={() => run(signOutOidc)}
        />
      </View>
    </View>
  );
}

function ClerkAccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  // Fixed once Clerk loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // Clerk reports sign-in and sign-out only through its auth store (the native views and the
  // T3 Connect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when Clerk's auth store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : shownSignedIn ? (
        <UserProfileView
          customPages={USER_PROFILE_CUSTOM_PAGES}
          isDismissible={false}
          onHostBack={onClose}
        />
      ) : (
        <AuthView isDismissible={false} onHostBack={onClose} />
      )}
    </View>
  );
}
