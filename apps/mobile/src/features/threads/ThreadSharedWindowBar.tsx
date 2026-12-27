import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { computerUseEnvironment } from "../../state/computerUse";
import { useAtomCommand } from "../../state/use-atom-command";

/** The Mac window this thread's agent can use, for as long as it can, and a way to end that. */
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

  const [{ app }] = share.windows;
  const titles = share.windows.flatMap(({ title }) => (title ? [title] : [])).join(", ");
  const stop = async () => {
    setStopping(true);
    const result = await stopShare({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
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
        {titles ? gt`Sharing ${{ app }}: ${{ title: titles }}` : gt`Sharing ${{ app }}`}
      </Text>
      {canStop ? (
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
