import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  separateWindows,
  sharedWindowApps,
  sharedWindowLabel,
} from "@t3tools/client-runtime/state/computer-use";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { computerUseEnvironment } from "../../state/computerUse.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

const STOP_ALL = "all";

/** apps/mobile's ThreadSharedWindowBar: the Mac windows this thread's agent can use, and Stop. */
export function ThreadSharedWindowBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const share = useAtomValue(computerUseEnvironment.threadShare(scopedThreadKey(threadRef)));
  const canStop = useAtomValue(
    computerUseEnvironment.stopShare.permissionAtom(threadRef.environmentId),
  );
  const [stopping, setStopping] = useState(false);
  if (share === null) return null;

  const app = sharedWindowApps(share.windows);
  const separate = separateWindows(share.windows);
  const titles = share.windows.flatMap(({ title }) => (title ? [title] : [])).join(", ");
  const stop = async (windowId?: string) => {
    setStopping(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      computerUseEnvironment.stopShare,
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, ...(windowId === undefined ? {} : { windowId }) },
      },
      { reportFailure: false },
    );
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      alert(
        mNow(msg("Couldn't stop sharing the window")),
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? mNow(msg("Try again.")),
      );
    }
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
        paddingBottom: 4,
      }}
    >
      <Icon name="macwindow" size={12} color={theme.muted} />
      <Text
        fontSize={12}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flex: 1, minWidth: 0 }}
      >
        {titles && separate.length === 0
          ? m(msg`Sharing ${{ app }}: ${{ title: titles }}`)
          : m(msg`Sharing ${{ app }}`)}
      </Text>
      {separate.length > 0 ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            minHeight: 44,
            paddingLeft: 8,
            paddingRight: 8,
          }}
        >
          <Text fontSize={16} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
            {m(msg({ context: "expand the list of shared Mac windows" })`Windows`)}
          </Text>
          <Icon name="chevron.down" size={11} color={theme.primaryText} />
          <MenuOverlay
            items={[
              ...separate.map((window) => {
                const label = sharedWindowLabel(window);
                return {
                  id: `window:${window.id}`,
                  title: canStop ? m(msg`Stop sharing ${{ app: label }}`) : label,
                  group: "",
                  on: false,
                  disabled: !canStop || stopping,
                };
              }),
              ...(canStop
                ? [
                    {
                      id: STOP_ALL,
                      title: m(msg("Stop sharing all windows")),
                      group: "",
                      on: false,
                      destructive: true,
                      disabled: stopping,
                    },
                  ]
                : []),
            ]}
            accessibilityTitle={m(msg("Shared windows"))}
            onSelect={(id) => void stop(id === STOP_ALL ? undefined : id.slice("window:".length))}
          />
        </View>
      ) : canStop ? (
        <Button
          label={m(msg({ context: "stop the computer use session" })`Stop`)}
          tone="text"
          compact
          disabled={stopping}
          onPress={() => void stop()}
        />
      ) : null}
    </View>
  );
}
