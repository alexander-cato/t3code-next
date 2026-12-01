import { useGT } from "gt-react";
import { CheckIcon, ListRestartIcon, PencilIcon, Undo2Icon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface DiffFileEditControlsProps {
  readonly filePath: string;
  readonly editing: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly onEdit: () => void;
  readonly onUndo: () => void;
  readonly onRevertAll: () => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}

/** A diff file header's edit entry, and while editing its undo, revert, save and cancel. */
export function DiffFileEditControls({
  filePath,
  editing,
  dirty,
  saving,
  onEdit,
  onUndo,
  onRevertAll,
  onSave,
  onCancel,
}: DiffFileEditControlsProps) {
  const gt = useGT();
  if (!editing) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-micro"
            variant="ghost"
            aria-label={gt("Edit {path}", { path: filePath })}
            disabled={saving}
            onClick={(event) => {
              event.stopPropagation();
              onEdit();
            }}
          />
        }
        label={saving ? gt("Saving...") : gt("Edit working copy")}
      >
        <PencilIcon className="size-3.5 text-muted-foreground/80" />
      </SharedTooltipTrigger>
    );
  }
  const control = (label: string, icon: ReactNode, onClick: () => void, disabled = false) => (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-micro"
          variant="ghost"
          aria-label={label}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation();
            onClick();
          }}
        />
      }
      label={label}
    >
      {icon}
    </SharedTooltipTrigger>
  );
  return (
    <span className="inline-flex items-center gap-0.5" data-diff-edit-controls>
      {control(gt("Undo edit"), <Undo2Icon className="size-3.5" />, onUndo, !dirty)}
      {control(
        gt("Revert all edits"),
        <ListRestartIcon className="size-3.5" />,
        onRevertAll,
        !dirty,
      )}
      {control(gt("Discard edits"), <XIcon className="size-3.5" />, onCancel)}
      {control(gt("Save {path}", { path: filePath }), <CheckIcon className="size-3.5" />, onSave)}
    </span>
  );
}
