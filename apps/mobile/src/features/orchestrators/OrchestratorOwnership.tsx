import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { ORCHESTRATOR_SYMBOL } from "./projectStatus";

export function useOrchestratorOwnershipLabel(owner: string | null) {
  const gt = useGT();
  if (owner === null) return null;
  const orchestrator = owner.trim() || gt`Orchestrator`;
  return gt`Owned by ${{ orchestrator }}`;
}

export function OrchestratorOwnershipMark() {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="size-5 shrink-0 items-center justify-center rounded-sm bg-primary/10"
    >
      <SymbolView
        name={ORCHESTRATOR_SYMBOL}
        size={13}
        type="monochrome"
        tintColorClassName="accent-primary"
      />
    </View>
  );
}
