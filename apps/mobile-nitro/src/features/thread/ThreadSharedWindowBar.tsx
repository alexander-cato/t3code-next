import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

/** apps/mobile's ThreadSharedWindowBar: the Mac window this thread's agent can use, and Stop. */
export function ThreadSharedWindowBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const share = useAtomValue(computerUseEnvironment.threadShare(scopedThreadKey(threadRef)));
  const canStop = useAtomValue(
    computerUseEnvironment.stopShare.permissionAtom(threadRef.environmentId),
  );
  const [stopping, setStopping] = useState(false);
  if (share === null) return null;

  const [{ app }] = share.windows;
  const titles = share.windows.flatMap(({ title }) => (title ? [title] : [])).join(", ");
  const stop = async () => {
    setStopping(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      computerUseEnvironment.stopShare,
      { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } },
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
        {titles ? m(msg`Sharing ${{ app }}: ${{ title: titles }}`) : m(msg`Sharing ${{ app }}`)}
      </Text>
      {canStop ? (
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
