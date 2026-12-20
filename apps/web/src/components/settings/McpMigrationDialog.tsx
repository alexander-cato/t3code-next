import type { EnvironmentId, McpMigrationInput, McpMigrationPreview } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState, type FormEvent } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export function useMcpMigrationDialog(environmentId: EnvironmentId) {
  const [session, setSession] = useState<{ id: number; input: McpMigrationInput } | null>(null);
  const nextId = useRef(0);
  const [preview, setPreview] = useState<McpMigrationPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inspect = useAtomCommand(serverEnvironment.mcpMigrationPreview, { reportFailure: false });
  const m = useMessages();

  const open = async (input: McpMigrationInput) => {
    const id = ++nextId.current;
    setSession({ id, input });
    setPreview(null);
    setError(null);
    setPending(true);
    const result = await inspect({ environmentId, input });
    if (id !== nextId.current) return;
    setPending(false);
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
    else setPreview(result.value);
  };

  const close = () => {
    nextId.current += 1;
    setSession(null);
  };
  return {
    open,
    dialog: (
      <Dialog
        open={session !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup className="max-w-xl">
          {session === null ? null : (
            <>
              <DialogHeader>
                <DialogTitle>
                  <T>Preview gateway migration</T>
                </DialogTitle>
                <DialogDescription>
                  <T>Review the settings CCode will save.</T>
                </DialogDescription>
              </DialogHeader>
              {preview !== null ? (
                <MigrationReview
                  key={session.id}
                  environmentId={environmentId}
                  input={session.input}
                  preview={preview}
                  onRefresh={() => void open(session.input)}
                  onClose={() => {
                    if (nextId.current === session.id) close();
                  }}
                />
              ) : (
                <>
                  <DialogPanel>
                    {pending ? (
                      <Spinner />
                    ) : (
                      <p role="alert" className="text-sm text-destructive">
                        {error}
                      </p>
                    )}
                  </DialogPanel>
                  <DialogFooter>
                    <Button variant="outline" onClick={close}>
                      <T>Close</T>
                    </Button>
                  </DialogFooter>
                </>
              )}
            </>
          )}
        </DialogPopup>
      </Dialog>
    ),
  };
}

function MigrationReview({
  environmentId,
  input,
  preview,
  onRefresh,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: McpMigrationInput;
  readonly preview: McpMigrationPreview;
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const apply = useAtomCommand(serverEnvironment.mcpMigrationApply, { reportFailure: false });
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const native = preview.native?.source;
  const required = preview.headers.filter((header) => header.action === "enter");
  const canApply =
    preview.gatewayEnabled &&
    !preview.applied &&
    required.every(({ name }) => Object.hasOwn(values, name) && values[name]!.trim() !== "");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canApply || busy) return;
    setBusy(true);
    setError(null);
    const result = await apply({
      environmentId,
      input: { ...input, revision: preview.revision, headers: values },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Gateway configured for ${{ server: result.value.name }}`,
    });
    onClose();
  };

  return (
    <form onSubmit={(event) => void submit(event)}>
      <DialogPanel>
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2">
            <dt className="text-muted-foreground">
              <T>Source</T>
            </dt>
            <dd className="wrap-break-word">
              <span className="font-medium">{native ? input.source.name : preview.name}</span>
              {native ? (
                <div>
                  {native.agent} · <code className="text-xs">{native.file}</code>
                </div>
              ) : (
                <div>
                  <T>CCode configuration</T>
                </div>
              )}
            </dd>
            <dt className="text-muted-foreground">
              <T>Destination</T>
            </dt>
            <dd>
              <span className="font-medium">{preview.name}</span>
              <div>{preview.project ?? gt`All projects on this environment`}</div>
            </dd>
            <dt className="text-muted-foreground">
              <T>Transport</T>
            </dt>
            <dd className="wrap-break-word">
              <T>Streamable HTTP via CCode gateway</T>
              <div className="font-mono text-xs">{preview.origin}</div>
            </dd>
            <dt className="text-muted-foreground">
              <T>Settings change</T>
            </dt>
            <dd>
              {preview.applied ? (
                <T>Gateway routing is already configured.</T>
              ) : native ? (
                preview.enabled ? (
                  <T>Create an enabled gateway server at the existing endpoint.</T>
                ) : (
                  <T>Create a disabled gateway server at the existing endpoint.</T>
                )
              ) : (
                <T>
                  Require the gateway for this server. Keep its endpoint, credentials, scope and
                  enabled state.
                </T>
              )}
            </dd>
          </dl>
          {preview.conflict === undefined ? null : (
            <p className="rounded-md bg-muted px-3 py-2">
              {gt`${{ taken: preview.conflict }} is in use. CCode will save this server as ${{ destination: preview.name }}.`}
            </p>
          )}
          <div className="space-y-2 border-t border-border pt-3">
            <h3 className="font-medium">
              <T>Authentication</T>
            </h3>
            <p className="text-muted-foreground">
              {native ? (
                <T>
                  Provider sign-ins stay with the provider. If this server offers OAuth, sign in
                  from the CCode server row after saving.
                </T>
              ) : (
                <T>
                  CCode keeps any existing gateway sign-in. Use the server row if it needs a new
                  sign-in.
                </T>
              )}
            </p>
            {preview.usesCustomOAuth ? (
              <p>
                <T>Keep the registered OAuth client.</T>
              </p>
            ) : null}
            {preview.headers
              .filter(({ action }) => action !== "enter")
              .map((header) => (
                <div key={header.name} className="wrap-break-word">
                  {header.reference === undefined ? (
                    gt`Keep ${{ header: header.name }}`
                  ) : (
                    <>
                      <code>{header.name}</code> · <code>{header.reference}</code>
                    </>
                  )}
                </div>
              ))}
            {!preview.applied &&
              required.map(({ name }) => (
                <label key={name} className="block space-y-1">
                  <span>{gt`Re-enter ${{ header: name }}`}</span>
                  <Input
                    type="password"
                    autoComplete="off"
                    value={Object.hasOwn(values, name) ? values[name] : ""}
                    onChange={(event) => setValues({ ...values, [name]: event.target.value })}
                    disabled={busy || !preview.gatewayEnabled}
                  />
                </label>
              ))}
          </div>
          {native === undefined ? null : (
            <div className="space-y-1 border-t border-border pt-3">
              <h3 className="font-medium">
                <T>Native configuration</T>
              </h3>
              {native.disabled ? (
                <p>
                  <T>This entry is disabled in the native config.</T>
                </p>
              ) : (
                <p>
                  <T>
                    This entry stays enabled in the native config. CCode cannot switch it off from
                    here.
                  </T>
                </p>
              )}
              {preview.omitted.length === 0 ? null : (
                <p className="wrap-break-word text-muted-foreground">
                  {gt`Settings left in the native config: ${{ fields: preview.omitted.join(", ") }}`}
                </p>
              )}
            </div>
          )}
          {preview.gatewayEnabled ? null : (
            <p className="text-muted-foreground">
              <T>The gateway is off. Turn it on in Labs before applying this migration.</T>
            </p>
          )}
          {error === null ? null : (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          {preview.applied ? <T>Close</T> : <T>Cancel</T>}
        </Button>
        {error === null ? null : (
          <Button type="button" variant="outline" onClick={onRefresh}>
            <T>Refresh preview</T>
          </Button>
        )}
        {!preview.gatewayEnabled && !preview.applied ? (
          <Button
            type="button"
            render={
              <Link
                to="/settings/labs"
                search={{ machine: environmentId }}
                hash="mcp-gateway-beta"
              />
            }
          >
            <T>Open Labs</T>
          </Button>
        ) : !preview.applied ? (
          <Button type="submit" disabled={!canApply || busy}>
            {busy && <Spinner size="sm" />}
            <T>Apply migration</T>
          </Button>
        ) : null}
      </DialogFooter>
    </form>
  );
}
