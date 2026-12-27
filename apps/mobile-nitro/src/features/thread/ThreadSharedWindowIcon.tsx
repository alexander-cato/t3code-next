import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Marks a thread whose agent can use a window on the user's Mac. Pressing it opens the thread. */
export function ThreadSharedWindowIcon(props: {
  readonly app: string;
  readonly onPress: () => void;
  readonly color?: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ padding: 2 }}>
      <Icon name="macwindow" size={12} color={props.color ?? theme.muted} />
      {/* An icon has no label of its own for a screen reader; the control over it does. */}
      <MenuOverlay
        items={[]}
        onSelect={() => {}}
        onPress={props.onPress}
        accessibilityTitle={m(msg`Sharing ${{ app: props.app }}`)}
      />
    </View>
  );
}
