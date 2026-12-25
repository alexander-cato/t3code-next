import { virtualMachineViewerUrl } from "@t3tools/client-runtime/state/virtual-machines";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import * as Option from "effect/Option";
import { AppState, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { virtualMachineEnvironment as vm } from "../../state/virtualMachines";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useVirtualMachineViewer } from "./useVirtualMachineViewer";
import { VirtualMachineStreamView } from "./VirtualMachineStreamView";

function onResume(listener: () => void) {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") listener();
  });
  return () => subscription.remove();
}

/** A macOS VM's desktop in the device preview. Opening it gives this thread control of the VM. */
export function VirtualMachinePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly name: string;
}) {
  const { environmentId, threadId, name } = props;
  const gt = useGT();
  const { themeVariables } = useAppearancePreferences();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const open = useAtomCommand(vm.open, { reportFailure: false });
  const { viewer, error, setError, reconnect } = useVirtualMachineViewer(
    { environmentId, threadId, name },
    { open, onResume },
  );

  if (viewer && prepared && !error)
    return (
      <VirtualMachineStreamView
        key={viewer.viewerPath}
        uri={virtualMachineViewerUrl(prepared.httpBaseUrl, viewer.viewerPath)}
        onFailure={setError}
      />
    );
  return (
    <View className="flex-1 items-center justify-center gap-4 px-6">
      {error ? (
        <>
          <AppText
            selectable
            accessibilityRole="alert"
            className="text-center text-sm text-foreground-muted"
          >
            {error}
          </AppText>
          <Button label={gt`Reconnect`} tone="secondary" onPress={reconnect} />
        </>
      ) : (
        <>
          <AppActivityIndicator color={themeVariables["--color-icon"]} />
          <AppText className="text-sm text-foreground-muted">
            {gt`Connecting to ${{ name }}…`}
          </AppText>
        </>
      )}
    </View>
  );
}
