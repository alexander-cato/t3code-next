import { SymbolView } from "../../components/ui/AppSymbol";

/** Marks a chat whose agent can use a window on the user's Mac. The row's label names the app. */
export function ThreadSharedWindowIcon(props: { readonly tintColorClassName: string }) {
  return (
    <SymbolView
      name="macwindow"
      size={12}
      tintColorClassName={props.tintColorClassName}
      type="monochrome"
    />
  );
}
