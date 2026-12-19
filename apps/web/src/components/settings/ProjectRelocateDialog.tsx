import { mapAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { getMessages, T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import { readLocalApi } from "../../localApi";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";

type RelocatedMember = Pick<
  SidebarProjectGroupMember,
  "environmentId" | "id" | "title" | "workspaceRoot" | "environmentLabel"
>;

/**
 * Points a checkout at the folder it moved to. Threads belong to the project, not the path,
 * so they stay; the server refuses a folder that is missing or already another project.
 */
export function ProjectRelocateDialog({
  member,
  onOpenChange,
}: {
  /** The checkout to move; null closes the dialog. */
  readonly member: RelocatedMember | null;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState<{ readonly key: string; readonly path: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const memberKey = member === null ? null : `${member.environmentId}:${member.id}`;
  const path =
    draft !== null && draft.key === memberKey ? draft.path : (member?.workspaceRoot ?? "");
  const trimmed = path.trim();
  const canSave =
    member !== null && !saving && trimmed.length > 0 && trimmed !== member.workspaceRoot;
  // The native picker browses this computer, so only its own environment gets one.
  const pickFolder =
    member !== null && member.environmentId === primaryEnvironmentId && window.desktopBridge
      ? readLocalApi()?.dialogs.pickFolder
      : undefined;

  const close = () => {
    setDraft(null);
    onOpenChange(false);
  };

  const browse = async () => {
    if (member === null || pickFolder === undefined || memberKey === null) return;
    const picked = await settlePromise(() =>
      pickFolder({ initialPath: trimmed || member.workspaceRoot }),
    );
    if (picked._tag === "Success" && picked.value) setDraft({ key: memberKey, path: picked.value });
  };

  const save = async () => {
    if (!canSave || member === null) return;
    setSaving(true);
    const result = mapAtomCommandResult(
      await updateProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, workspaceRoot: trimmed },
      }),
      () => undefined,
    );
    setSaving(false);
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Could not change the project folder`, result, await getMessages());
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Moved ${{ project: member.title }}`,
      description: gt`Its threads stay with the project.`,
    });
    close();
  };

  return (
    <Dialog
      open={member !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Change project folder</T>
          </DialogTitle>
          <DialogDescription>
            {member?.environmentLabel ? (
              <T>
                Point <Var>{member.title}</Var> at the folder it moved to on{" "}
                <Var>{member.environmentLabel}</Var>. Threads stay with the project. Threads in
                their own worktrees keep using them.
              </T>
            ) : (
              <T>
                Point <Var>{member?.title ?? ""}</Var> at the folder it moved to. Threads stay with
                the project. Threads in their own worktrees keep using them.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <Label htmlFor={`${formId}-path`}>
              <T>Folder</T>
            </Label>
            <div className="flex gap-2">
              <Input
                id={`${formId}-path`}
                className="min-w-0 flex-1"
                value={path}
                onChange={(event) =>
                  memberKey !== null && setDraft({ key: memberKey, path: event.target.value })
                }
                spellCheck={false}
                autoFocus
              />
              {pickFolder ? (
                <Button type="button" variant="outline" onClick={() => void browse()}>
                  <T>Browse…</T>
                </Button>
              ) : null}
            </div>
            {member !== null ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  Currently <Var>{member.workspaceRoot}</Var>
                </T>
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            <T>Move project</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
