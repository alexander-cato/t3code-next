import { T } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, type RefObject, useRef } from "react";

import { Command, CommandFooter, CommandInput, CommandPanel } from "./ui/command";
import { Kbd } from "./ui/kbd";

/**
 * Keeps typing out of the composer behind the modal: a view that replaces another
 * mounts with focus on the body, and enabling or disabling the input moves focus
 * between it and the dialog. Focus the user put on another control stays there.
 */
function claimFocusInOpenDialog(input: HTMLInputElement, disabled: boolean, isMount: boolean) {
  const active = input.ownerDocument.activeElement;
  const dialog = input.closest<HTMLElement>('[role="dialog"]');
  const onShell = !active || active === input.ownerDocument.body || active === dialog;
  if (onShell || active === input || (isMount && dialog?.contains(active))) {
    (disabled ? dialog : input)?.focus();
  }
  // The dialog's focus manager can move focus to the popup itself once the old input is gone,
  // after this ran; typing there reaches nothing, so take it back once.
  requestAnimationFrame(() => {
    const dialog = input.closest('[role="dialog"]');
    if (input.isConnected && dialog !== null && input.ownerDocument.activeElement === dialog) {
      input.focus();
    }
  });
}

export interface PendingInputSelection {
  readonly value: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly direction: "forward" | "backward" | "none" | null;
}

function restorePendingSelection(
  input: HTMLInputElement,
  pendingSelectionRef: RefObject<PendingInputSelection | null> | undefined,
) {
  const selection = pendingSelectionRef?.current;
  if (!pendingSelectionRef || !selection) return;
  pendingSelectionRef.current = null;
  if (input.value !== selection.value) return;
  input.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined);
}

function PaletteKeyHint(props: { readonly keys: ReactNode; readonly label: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {props.keys}
      <span className="text-xs font-normal leading-none">{props.label}</span>
    </span>
  );
}

type CommandPaletteContentProps = Omit<ComponentProps<typeof Command>, "children"> & {
  readonly children: ReactNode;
  readonly escapeLabel?: ReactNode;
  readonly footerActionLabel?: ReactNode;
  readonly footerTrailing?: ReactNode;
  readonly inputAccessory?: ReactNode;
  readonly inputProps: ComponentProps<typeof CommandInput>;
  readonly pendingSelectionRef?: RefObject<PendingInputSelection | null>;
  readonly panelSize?: "list" | "tall-list" | "fill";
  readonly showBackHint?: boolean;
  readonly testId?: string;
};

export function CommandPaletteContent({
  children,
  escapeLabel,
  footerActionLabel,
  footerTrailing,
  inputAccessory,
  inputProps,
  pendingSelectionRef,
  panelSize = "list",
  showBackHint,
  testId,
  ...commandProps
}: CommandPaletteContentProps) {
  const inputDisabled = Boolean(inputProps.disabled);
  const mountedInputRef = useRef<HTMLInputElement | null>(null);
  return (
    <div className="contents" data-testid={testId}>
      <Command {...commandProps}>
        <div className="relative">
          <CommandInput
            autoFocus={false}
            {...inputProps}
            ref={(input) => {
              if (!input) return;
              const isMount = mountedInputRef.current !== input;
              mountedInputRef.current = input;
              restorePendingSelection(input, pendingSelectionRef);
              claimFocusInOpenDialog(input, inputDisabled || input.disabled, isMount);
            }}
          />
          {inputAccessory}
        </div>
        <CommandPanel
          className={
            panelSize === "fill"
              ? "flex min-h-0 flex-1 flex-col"
              : panelSize === "tall-list"
                ? "max-h-[min(34rem,76vh)]"
                : "flex max-h-[min(22rem,calc(100vh-12rem))] min-h-0 flex-col"
          }
        >
          {children}
        </CommandPanel>
        <CommandFooter className="flex-wrap">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
            <PaletteKeyHint
              keys={
                <span className="inline-flex items-center gap-0.5">
                  <Kbd>
                    <ArrowUpIcon />
                  </Kbd>
                  <Kbd>
                    <ArrowDownIcon />
                  </Kbd>
                </span>
              }
              label={<T>Navigate</T>}
            />
            {footerActionLabel !== undefined ? (
              <PaletteKeyHint keys={<Kbd>Enter</Kbd>} label={footerActionLabel} />
            ) : null}
            {showBackHint ? (
              <PaletteKeyHint keys={<Kbd>Backspace</Kbd>} label={<T>Back</T>} />
            ) : null}
            <PaletteKeyHint keys={<Kbd>Esc</Kbd>} label={escapeLabel ?? <T>Close</T>} />
          </div>
          {footerTrailing ? (
            <div className="ms-auto flex shrink-0 items-center">{footerTrailing}</div>
          ) : null}
        </CommandFooter>
      </Command>
    </div>
  );
}
