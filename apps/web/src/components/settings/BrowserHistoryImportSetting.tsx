import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { BrowserImportSource } from "@t3tools/contracts/browserImport";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";
import { importBrowserHistoryForProject } from "~/browserHistoryStore";
import { previewBridge } from "~/components/preview/previewBridge";
import { useProjects } from "~/state/entities";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function BrowserHistoryImportSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<ReadonlyArray<BrowserImportSource> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const bridge = previewBridge;

  return (
    <SettingsRow
      {...searchableSetting("browser-history-import")}
      description={gt`Copy recent visits from a browser on this device into a project's browser history.`}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={!bridge}
          onClick={() => {
            if (!bridge) return;
            setSources(null);
            setLoadFailed(false);
            setOpen(true);
            void bridge
              .listBrowserHistoryImportSources()
              .then(setSources, () => setLoadFailed(true));
          }}
        >
          <T>Choose browser</T>
        </Button>
      }
    >
      {open && bridge ? (
        <HistoryImportDialog
          bridge={bridge}
          sources={sources}
          loadFailed={loadFailed}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </SettingsRow>
  );
}

function HistoryImportDialog({
  bridge,
  sources,
  loadFailed,
  onClose,
}: {
  readonly bridge: NonNullable<typeof previewBridge>;
  readonly sources: ReadonlyArray<BrowserImportSource> | null;
  readonly loadFailed: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const id = useId();
  const projects = useProjects()
    .filter((project) => !project.archivedAt)
    .map((project) => {
      const ref = scopeProjectRef(project.environmentId, project.id);
      return { ref, key: scopedProjectKey(ref), title: project.title, root: project.workspaceRoot };
    });
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [profileDirectory, setProfileDirectory] = useState<string | null>(null);
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"read" | "empty" | "project" | null>(null);
  const source = sources?.find(({ id }) => id === sourceId) ?? sources?.[0];
  const profile =
    source?.profiles.find(({ directory }) => directory === profileDirectory) ?? source?.profiles[0];
  const project =
    projects.find(({ key }) => key === projectKey) ??
    (projects.length === 1 ? projects[0] : undefined);

  const runImport = () => {
    if (!source || !profile || !project || busy) return;
    setError(null);
    setBusy(true);
    void bridge
      .readBrowserHistory({ sourceId: source.id, sourceProfileDirectory: profile.directory })
      .then(async (entries) => {
        if (entries.length === 0) {
          setError("empty");
          return;
        }
        if (!(await importBrowserHistoryForProject(project.ref, entries))) {
          setError("project");
          return;
        }
        toastManager.add({
          type: "success",
          title: gt`Browser history imported`,
          description: gt`Look under Recently used in the project's browser.`,
        });
        onClose();
      })
      .catch(() => setError("read"))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            <T>Import browser history</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Imported visits appear under Recently used for the selected project on this device.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {loadFailed ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Could not look for browser profiles. Close this dialog and try again.</T>
            </p>
          ) : sources === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              <T>Looking for browsers…</T>
            </p>
          ) : sources.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No supported browser history found on this device.</T>
            </p>
          ) : (
            <>
              <div className="space-y-1">
                <Label htmlFor={`${id}-browser`}>
                  <T>Source browser</T>
                </Label>
                <Select
                  disabled={busy}
                  value={source?.id ?? null}
                  onValueChange={(value) => {
                    setSourceId(value);
                    setProfileDirectory(null);
                    setError(null);
                  }}
                >
                  <SelectTrigger id={`${id}-browser`}>
                    <SelectValue>{source?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {sources.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {source && source.profiles.length > 1 ? (
                <div className="space-y-1">
                  <Label htmlFor={`${id}-profile`}>
                    <T>Source profile</T>
                  </Label>
                  <Select
                    disabled={busy}
                    value={profile?.directory ?? null}
                    onValueChange={(value) => {
                      setProfileDirectory(value);
                      setError(null);
                    }}
                  >
                    <SelectTrigger id={`${id}-profile`}>
                      <SelectValue>{profile?.name}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {source.profiles.map((item) => (
                        <SelectItem key={item.directory} value={item.directory}>
                          {item.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              <div className="space-y-1">
                <Label htmlFor={`${id}-project`}>
                  <T>Destination project</T>
                </Label>
                <Select
                  disabled={busy || projects.length === 0}
                  value={project?.key ?? null}
                  onValueChange={setProjectKey}
                >
                  <SelectTrigger id={`${id}-project`}>
                    <SelectValue placeholder={gt`Choose a project`}>{project?.title}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((item) => (
                      <SelectItem key={item.key} value={item.key} label={item.title}>
                        <span className="block truncate">{item.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {item.root}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {projects.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Add a project before importing history.</T>
                </p>
              ) : null}
            </>
          )}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error === "read" ? (
                source?.id === "safari" ? (
                  <T>
                    Could not read Safari history. Check Full Disk Access in System Settings and try
                    again.
                  </T>
                ) : (
                  <T>Could not read browser history. Close the source browser and try again.</T>
                )
              ) : error === "empty" ? (
                <T>This profile has no recent web visits to import.</T>
              ) : (
                <T>This project is no longer available. Choose another project.</T>
              )}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={busy} />} disabled={busy}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={!source || !profile || !project || busy} onClick={runImport}>
            {busy ? <T>Importing…</T> : <T>Import history</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
