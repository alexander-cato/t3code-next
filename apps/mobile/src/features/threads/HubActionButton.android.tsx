import { Button, type ButtonProps } from "../../components/ui/Button";

/** Android's native button already meets the 48dp touch target. */
export function HubActionButton(props: Omit<ButtonProps, "size">) {
  return <Button {...props} />;
}
