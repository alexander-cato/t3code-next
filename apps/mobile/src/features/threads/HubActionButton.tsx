import { Pressable } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import type { ButtonProps } from "../../components/ui/Button";
import { cn } from "../../lib/cn";

const TONE_CLASS_NAMES = {
  contrast: ["bg-foreground", "text-screen"],
  primary: ["bg-primary", "text-primary-foreground"],
  secondary: ["bg-secondary", "text-secondary-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
  text: ["bg-transparent", "text-primary-text"],
} as const;

/**
 * iOS draws a partial-detent sheet's content scaled down, and a rem height scales with it: 48pt
 * measured about 40pt there. Points, like the Hub's 56pt rows, keep the scaled target above 44pt.
 */
const HUB_ACTION_MIN_HEIGHT = 56;

export function HubActionButton(props: Omit<ButtonProps, "size">) {
  const [containerClassName, labelClassName] = TONE_CLASS_NAMES[props.tone ?? "secondary"];
  const disabled = Boolean(props.disabled || props.loading);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      style={{ minHeight: HUB_ACTION_MIN_HEIGHT }}
      className={cn(
        "flex-row items-center justify-center gap-2 rounded-full px-5 active:opacity-70",
        props.fullWidth ? "w-full" : "self-start",
        disabled ? "bg-subtle-strong" : containerClassName,
      )}
    >
      {props.loading ? (
        <AppActivityIndicator colorClassName="accent-foreground-muted" />
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={18}
          tintColorClassName={
            disabled ? "accent-foreground-muted" : labelClassName.replace("text-", "accent-")
          }
        />
      ) : null}
      <AppText
        className={cn(
          "min-w-0 shrink text-center font-t3-medium",
          disabled ? "text-foreground-muted" : labelClassName,
        )}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}
