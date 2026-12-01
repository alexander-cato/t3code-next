import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { signOutOidc, startOidcSignIn, useOidcSnapshot } from "../cloud/oidcAuth";
import { cloudAuthProvider, hasCloudPublicConfig } from "../cloud/publicConfig";
import { T3ConnectProfilePage } from "../cloud/T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  if (!hasCloudPublicConfig()) return null;
  return cloudAuthProvider() === "oidc" ? (
    <OidcSettingsAuthRouteScreen />
  ) : (
    <ConfiguredSettingsAuthRouteScreen />
  );
}

/** OIDC accounts sign in through the system browser; there is no native profile UI. */
function OidcSettingsAuthRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const snapshot = useOidcSnapshot();
  const [pending, setPending] = useState(false);
  const run = (action: () => Promise<void>) => {
    setPending(true);
    void action().finally(() => setPending(false));
  };

  if (snapshot._tag === "Loading") return <View collapsable={false} className="flex-1 bg-sheet" />;

  if (snapshot._tag === "SignedOut") {
    return (
      <View collapsable={false} className="flex-1 gap-4 bg-sheet px-5 pt-6">
        <Text className="text-sm leading-normal text-foreground-muted">
          {gt("Sign in to your T3 account to set up {product}.", { product: "T3 Connect" })}
        </Text>
        <Button
          label={gt("Sign in")}
          tone="primary"
          disabled={pending}
          onPress={() => run(() => startOidcSignIn())}
        />
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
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
          label={gt("Use another account")}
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
          label={gt("Sign out")}
          tone="text"
          disabled={pending}
          onPress={() => run(signOutOidc)}
        />
      </View>
    </View>
  );
}

function ConfiguredSettingsAuthRouteScreen() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  // Once signed in, stay on the profile view so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);

  // Clerk reports sign-out only through its auth store (the native profile view
  // and the T3 Connect page can both sign out), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when Clerk's auth store reports a sign-out from the profile view or Connect page
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && isSignedIn === false) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {isLoaded ? (
        hasBeenSignedIn ? (
          <UserProfileView
            customPages={USER_PROFILE_CUSTOM_PAGES}
            isDismissible={false}
            onHostBack={handleHostBack}
          />
        ) : (
          <AuthView isDismissible={false} onHostBack={handleHostBack} />
        )
      ) : null}
    </View>
  );
}
