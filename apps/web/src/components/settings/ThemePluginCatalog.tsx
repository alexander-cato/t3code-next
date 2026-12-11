import { T, useGT } from "gt-react";
import { PuzzleIcon, UploadIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";

import pluginIndex from "../../themePluginIndex.json";
import {
  getInstalledThemePlugins,
  installThemePlugin,
  parseThemePluginFile,
  readThemePluginIndex,
  removeThemePlugin,
  setThemePluginEnabled,
  subscribeToThemePlugins,
  THEME_PLUGIN_MAX_BYTES,
} from "../../themePlugins";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";

const catalog = readThemePluginIndex(pluginIndex);
const EMPTY: readonly [] = [];
type CatalogError = "file" | "already-installed" | "storage";

export function ThemePluginCatalog() {
  const gt = useGT();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<CatalogError | null>(null);
  const installed = useSyncExternalStore(
    subscribeToThemePlugins,
    getInstalledThemePlugins,
    () => EMPTY,
  );
  const plugins = new Map<string, { manifest: (typeof catalog)[number]; enabled: boolean | null }>(
    catalog.map((manifest) => [manifest.id, { manifest, enabled: null }]),
  );
  for (const entry of installed) plugins.set(entry.manifest.id, entry);

  const changePlugins = (change: () => void) => {
    setError(null);
    try {
      change();
    } catch {
      setError("storage");
    }
  };

  const importFile = async (file: File) => {
    try {
      const manifest =
        file.size <= THEME_PLUGIN_MAX_BYTES ? parseThemePluginFile(await file.text()) : null;
      if (manifest)
        changePlugins(() => {
          if (!installThemePlugin(manifest)) setError("already-installed");
        });
      else setError("file");
    } catch {
      setError("file");
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) setError(null);
      }}
    >
      <DialogTrigger render={<Button size="xs" variant="outline" />}>
        <PuzzleIcon />
        <T>Plugin catalog</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Theme plugins</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Install a palette from the catalog or a local JSON file. Enabled themes appear in your
              theme picker on this device.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div>
            <Button size="sm" variant="outline" onClick={() => picker.current?.click()}>
              <UploadIcon />
              <T>Import plugin file</T>
            </Button>
            <input
              ref={picker}
              hidden
              type="file"
              accept=".json,application/json"
              aria-label={gt`Theme plugin file`}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void importFile(file);
              }}
            />
          </div>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error === "file" ? (
                <T>Choose a valid version 1 theme plugin JSON file under 32 KB.</T>
              ) : error === "already-installed" ? (
                <T>A plugin with this ID is already installed.</T>
              ) : (
                <T>Couldn’t save plugins on this device.</T>
              )}
            </p>
          )}
          <ul className="divide-y divide-border rounded-lg border">
            {[...plugins.values()].map(({ manifest, enabled }) => (
              <li
                key={manifest.id}
                className="flex flex-wrap items-center justify-between gap-3 p-3"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span
                    className="mt-1 flex size-6 shrink-0 overflow-hidden rounded-full border"
                    aria-hidden
                  >
                    <span
                      className="w-1/2 bg-background"
                      style={{ backgroundColor: manifest.colors.canvas }}
                    />
                    <span
                      className="w-1/2 bg-primary"
                      style={{ backgroundColor: manifest.colors.accent }}
                    />
                  </span>
                  <div className="min-w-0">
                    <h3 className="wrap-anywhere text-sm font-medium">{manifest.name}</h3>
                    <p className="wrap-anywhere text-xs text-muted-foreground">
                      {manifest.description}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  {enabled === null ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        changePlugins(() => {
                          installThemePlugin(manifest);
                        })
                      }
                    >
                      <T context="install a plugin">Install</T>
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          changePlugins(() => setThemePluginEnabled(manifest.id, !enabled))
                        }
                      >
                        {enabled ? (
                          <T context="disable a plugin">Disable</T>
                        ) : (
                          <T context="enable a plugin">Enable</T>
                        )}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => changePlugins(() => removeThemePlugin(manifest.id))}
                      >
                        <T context="uninstall a plugin">Remove</T>
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
