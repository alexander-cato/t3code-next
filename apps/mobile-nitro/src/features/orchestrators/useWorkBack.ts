import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useLayoutEffect, useRef } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";

/**
 * While `active`, Android's Back returns to Work instead of closing the screen that shows it. Call it
 * from the page: a lazy list unmounts its rows as they scroll away, and the handler with them.
 */
export function useWorkBack(active: boolean, onBack: () => void) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const latest = useRef(onBack);
  useLayoutEffect(() => {
    latest.current = onBack;
  });
  useLayoutEffect(() => {
    if (Platform.OS !== "android" || !active || !focused) return;
    navigation.setOptions({ onAndroidBackPress: () => latest.current() });
    return () => navigation.setOptions({ onAndroidBackPress: undefined });
  }, [navigation, active, focused]);
}
