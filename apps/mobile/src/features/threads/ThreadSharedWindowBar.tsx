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
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { computerUseEnvironment } from "../../state/computerUse";
import { useAtomCommand } from "../../state/use-atom-command";

const STOP_ALL = "all";

/** The Mac windows this thread's agent can use, for as long as it can, and a way to end that. */
export function ThreadSharedWindowBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const share = useAtomValue(computerUseEnvironment.threadShare(scopedThreadKey(threadRef)));
  const canStop = useAtomValue(
    computerUseEnvironment.stopShare.permissionAtom(threadRef.environmentId),
  );
  const stopShare = useAtomCommand(computerUseEnvironment.stopShare, "stop sharing a window");
  const [stopping, setStopping] = useState(false);
  if (share === null) return null;

  const app = sharedWindowApps(share.windows);
  const separate = separateWindows(share.windows);
  const titles = share.windows.flatMap(({ title }) => (title ? [title] : [])).join(", ");
  const stop = async (windowId?: string) => {
    setStopping(true);
    const result = await stopShare({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, ...(windowId === undefined ? {} : { windowId }) },
    });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Couldn't stop sharing the window`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
      );
    }
  };

  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="macwindow" size={12} tintColorClassName="accent-foreground-muted" />
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        {titles && separate.length === 0
          ? gt`Sharing ${{ app }}: ${{ title: titles }}`
          : gt`Sharing ${{ app }}`}
      </Text>
      {separate.length > 0 ? (
        <Menu
          actions={[
            ...separate.map((window) => {
              const label = sharedWindowLabel(window);
              return {
                id: `window:${window.id}`,
                title: canStop ? gt`Stop sharing ${{ app: label }}` : label,
                attributes: { disabled: !canStop || stopping },
              };
            }),
            ...(canStop
              ? [
                  {
                    id: STOP_ALL,
                    title: gt`Stop sharing all windows`,
                    attributes: { destructive: true, disabled: stopping },
                  },
                ]
              : []),
          ]}
          onPressAction={({ nativeEvent: { event } }) => {
            if (event === STOP_ALL) void stop();
            else void stop(event.slice("window:".length));
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Shared windows`}
            className="min-h-[44px] flex-row items-center gap-1 px-2 active:opacity-70"
          >
            <Text className="font-t3-medium text-primary-text">
              {gt({ context: "expand the list of shared Mac windows" })`Windows`}
            </Text>
            <SymbolView name="chevron.down" size={11} tintColorClassName="accent-primary-text" />
          </Pressable>
        </Menu>
      ) : canStop ? (
        <Button
          label={gt({ context: "stop the computer use session" })`Stop`}
          accessibilityLabel={gt`Stop sharing ${{ app }}`}
          tone="text"
          disabled={stopping}
          onPress={() => void stop()}
        />
      ) : null}
    </View>
  );
}
