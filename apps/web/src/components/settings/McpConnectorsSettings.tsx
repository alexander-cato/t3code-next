import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, McpConnectorStatus, ProviderInstanceId } from "@t3tools/contracts";
import { CheckIcon, CopyIcon, EllipsisIcon, ExternalLinkIcon, PlusIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  EMPTY_MCP_CONNECTOR_DRAFT,
  mcpConnectorConfigFrom,
  mcpConnectorDraftFrom,
  mcpConnectorDraftProblem,
  mcpConnectorDraftProblemMessage,
  mcpConnectorHost,
  mcpConnectorIdentityLocked,
  mcpConnectorStatusLabel,
  mcpConnectorStatusVariant,
  parseMcpToolNames,
  withMcpConnectorGrant,
  type McpConnectorDraft,
} from "./McpConnectorsSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const connectors = serverEnvironment.mcpConnectors;

export function McpConnectorsSettings() {
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  return (
    <SettingsPageContainer>
      {environmentId === null ? null : (
        <McpConnectorsPanel key={environmentId} environmentId={environmentId} />
      )}
    </SettingsPageContainer>
  );
}

type Editing = { readonly status: McpConnectorStatus | null } | null;

function McpConnectorsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const canManage = useAtomValue(connectors.save.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    canManage ? connectors.list({ environmentId, input: {} }) : null,
    messages,
  );
  const revoke = useAtomCommand(connectors.revoke, { label: "mcp connector disconnect" });
  const remove = useAtomCommand(connectors.remove, { label: "mcp connector remove" });
  const [editing, setEditing] = useState<Editing>(null);
  const signInFlow = useMcpConnectorSignIn(environmentId, () => query.refresh());
  const pendingSignIn = signInFlow.signIn;
  const [busy, setBusy] = useState<string | null>(null);
  const section = {
    ...setting("mcp-connectors"),
    title: gt("MCP connectors"),
  };

  const warnIfNotRevokedRemotely = (name: string, remoteRevoked: boolean) => {
    toastManager.add(
      remoteRevoked
        ? { type: "success", title: gt("Disconnected {name}", { name }) }
        : {
            type: "warning",
            title: gt("Disconnected {name} here", { name }),
            description: gt(
              "Agents can no longer use it, but the service didn't confirm it revoked access. Revoke T3 Code from the service's own settings too.",
            ),
          },
    );
  };

  const disconnect = async (name: string) => {
    setBusy(name);
    const result = await revoke({ environmentId, input: { name } });
    setBusy(null);
    if (result._tag === "Success") warnIfNotRevokedRemotely(name, result.value.remoteRevoked);
    query.refresh();
  };

  const removeConnector = async (name: string) => {
    const confirmed = await ensureLocalApi()
      .dialogs.confirm(
        gt("Remove {name}? Agents lose access and its sign-in is revoked.", { name }),
        { variant: "destructive" },
      )
      .catch(() => false);
    if (!confirmed) return;
    setBusy(name);
    const result = await remove({ environmentId, input: { name } });
    setBusy(null);
    if (result._tag === "Success") warnIfNotRevokedRemotely(name, result.value.remoteRevoked);
    query.refresh();
  };

  return (
    <>
      <SettingsSection
        {...section}
        headerAction={
          canManage ? (
            <Button size="xs" variant="outline" onClick={() => setEditing({ status: null })}>
              <PlusIcon />
              <T>Add connector</T>
            </Button>
          ) : null
        }
      >
        <SettingsRow
          title={gt("One sign-in for every account")}
          description={gt(
            "Add an MCP server once and sign in once. Then choose which tools each provider account may use. Sign-ins stay on this environment.",
          )}
        />
        {!canManage ? (
          <SettingsRow
            title={gt("Can't manage connectors here")}
            description={gt(
              "This connection doesn't have permission to manage providers on this environment.",
            )}
          />
        ) : query.data === null ? (
          query.error === null ? (
            <div className="grid gap-3 px-4 py-3">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : (
            <SettingsRow
              title={gt("Couldn't load connectors")}
              description={query.error}
              control={
                <Button size="xs" variant="outline" onClick={query.refresh}>
                  {gt("Retry")}
                </Button>
              }
            />
          )
        ) : query.data.length === 0 ? (
          <SettingsRow
            title={gt("No connectors yet")}
            description={gt(
              "Agents can still use MCP servers set up in each provider's own settings.",
            )}
          />
        ) : (
          query.data.map((connector) => {
            const { name } = connector.config;
            const accounts = connector.config.grants.length;
            const rowBusy = busy === name;
            return (
              <SettingsRow
                key={name}
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono">{name}</span>
                    <Badge size="sm" variant={mcpConnectorStatusVariant(connector.status)}>
                      {mcpConnectorStatusLabel(connector.status, messages)}
                    </Badge>
                  </span>
                }
                description={
                  accounts === 0
                    ? gt("{host} · No accounts can use it yet", {
                        host: mcpConnectorHost(connector.config.endpoint),
                      })
                    : gt(
                        "{host} · {count, plural, one {{count} account can use it} other {{count} accounts can use it}}",
                        { host: mcpConnectorHost(connector.config.endpoint), count: accounts },
                      )
                }
                control={
                  canManage ? (
                    <>
                      {connector.status === "connected" ? null : (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={rowBusy}
                          onClick={() => void signInFlow.begin(name)}
                        >
                          {connector.status === "expired" ? gt("Sign in again") : gt("Sign in")}
                        </Button>
                      )}
                      <Menu>
                        <MenuTrigger
                          render={<Button size="icon-xs" variant="ghost" />}
                          aria-label={gt("More actions for {name}", { name })}
                          disabled={rowBusy}
                        >
                          {rowBusy ? <Spinner className="size-3" /> : <EllipsisIcon />}
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem onClick={() => setEditing({ status: connector })}>
                            {gt("Edit", { $context: "edit an MCP connector" })}
                          </MenuItem>
                          {mcpConnectorIdentityLocked(connector.status) ? (
                            <MenuItem onClick={() => void disconnect(name)}>
                              <T>Disconnect</T>
                            </MenuItem>
                          ) : null}
                          <MenuItem
                            variant="destructive"
                            onClick={() => void removeConnector(name)}
                          >
                            {gt("Remove", { $context: "remove an MCP connector" })}
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    </>
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {editing ? (
        <McpConnectorDialog
          environmentId={environmentId}
          status={editing.status}
          onClose={() => setEditing(null)}
          onSaved={() => query.refresh()}
        />
      ) : null}
      {pendingSignIn ? (
        <McpConnectorSignInDialog
          key={pendingSignIn.name}
          signIn={pendingSignIn}
          onRetry={() => void signInFlow.begin(pendingSignIn.name)}
          onFinish={(url, callbackUrl) =>
            void signInFlow.finish(pendingSignIn.name, url, callbackUrl)
          }
          onClose={signInFlow.close}
        />
      ) : null}
    </>
  );
}

function McpConnectorDialog({
  environmentId,
  status,
  onClose,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: McpConnectorStatus | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const accounts = providerInstanceEntriesFor(providers, settings, null);
  const save = useAtomCommand(connectors.save, { reportFailure: false });
  const [draft, setDraft] = useState<McpConnectorDraft>(() =>
    status ? mcpConnectorDraftFrom(status.config) : EMPTY_MCP_CONNECTOR_DRAFT,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showProblem, setShowProblem] = useState(false);
  const editing = status !== null;
  const locked = mcpConnectorIdentityLocked(status?.status ?? null);
  const problem = mcpConnectorDraftProblem(draft);
  const set = (patch: Partial<McpConnectorDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const setGrant = (instanceId: ProviderInstanceId, tools: string | null) =>
    setDraft((current) => withMcpConnectorGrant(current, instanceId, tools));

  const submit = async () => {
    if (problem) {
      setShowProblem(true);
      return;
    }
    setSaving(true);
    const result = await save({
      environmentId,
      input: mcpConnectorConfigFrom(
        draft,
        accounts.map((account) => account.instanceId),
      ),
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, messages));
      return;
    }
    onSaved();
    onClose();
  };

  const field = (
    key: keyof Omit<McpConnectorDraft, "grants">,
    label: string,
    options: {
      readonly disabled?: boolean;
      readonly placeholder?: string;
      readonly hint?: string;
    } = {},
  ) => (
    <div className="grid gap-1.5">
      <Label htmlFor={`${formId}-${key}`}>{label}</Label>
      <Input
        id={`${formId}-${key}`}
        autoComplete="off"
        spellCheck={false}
        disabled={saving || options.disabled === true}
        placeholder={options.placeholder}
        aria-invalid={showProblem && problem === key}
        value={draft[key]}
        onChange={(event) => set({ [key]: event.target.value })}
      />
      {options.hint ? <p className="text-xs text-muted-foreground">{options.hint}</p> : null}
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {editing ? gt("Edit {name}", { name: status.config.name }) : gt("Add MCP connector")}
          </DialogTitle>
          <DialogDescription>
            <T>
              Use a public OAuth client with PKCE and a redirect address registered for it. T3 Code
              keeps the tokens on this environment; agents never see them.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {field("name", gt("Name"), { disabled: editing, placeholder: "linear" })}
            {field("endpoint", gt("Server address"), {
              disabled: locked,
              placeholder: "https://mcp.example.com/mcp",
            })}
            {locked ? (
              <p className="text-xs text-muted-foreground">
                <T>Disconnect first to change the server address or OAuth details.</T>
              </p>
            ) : null}
            <fieldset className="grid gap-4 sm:grid-cols-2">
              <legend className="mb-2 text-sm font-medium">
                <T>OAuth</T>
              </legend>
              {field("authorizationUrl", gt("Authorization address"), { disabled: locked })}
              {field("tokenUrl", gt("Token address"), { disabled: locked })}
              {field("clientId", gt("Client ID"), { disabled: locked })}
              {field("redirectUri", gt("Redirect address"), { disabled: locked })}
              {field("scope", gt("Scope"), {
                disabled: locked,
                hint: gt("Optional. Separate scopes with spaces."),
              })}
              {field("revocationUrl", gt("Revocation address"), {
                disabled: locked,
                hint: gt("Optional. Lets Disconnect revoke access at the service too."),
              })}
            </fieldset>
            <fieldset className="grid gap-3">
              <legend className="mb-1 text-sm font-medium">
                <T>Accounts and tools</T>
              </legend>
              <p className="text-xs text-muted-foreground">
                <T>
                  List the exact tool names each account may call, one per line. An account with
                  none listed can't use this connector.
                </T>
              </p>
              {accounts.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>No provider accounts on this environment.</T>
                </p>
              ) : (
                accounts.map((account) => {
                  const tools = draft.grants[account.instanceId];
                  const enabled = tools !== undefined;
                  return (
                    <div key={account.instanceId} className="grid gap-2">
                      <label className="flex cursor-pointer items-center gap-2 text-sm">
                        <Checkbox
                          checked={enabled}
                          disabled={saving}
                          onCheckedChange={(checked) =>
                            setGrant(account.instanceId, checked === true ? (tools ?? "") : null)
                          }
                        />
                        <span className="min-w-0 truncate">{account.displayName}</span>
                        {enabled ? (
                          <span className="ms-auto text-xs text-muted-foreground tabular-nums">
                            {gt("{count, plural, one {{count} tool} other {{count} tools}}", {
                              count: parseMcpToolNames(tools).length,
                            })}
                          </span>
                        ) : null}
                      </label>
                      {enabled ? (
                        <Textarea
                          aria-label={gt("Tools {account} may use", {
                            account: account.displayName,
                          })}
                          size="sm"
                          spellCheck={false}
                          disabled={saving}
                          // oxlint-disable-next-line t3code/no-untranslated-copy -- example MCP tool names, which are code
                          placeholder={"search_issues\ncreate_issue"}
                          value={tools}
                          onChange={(event) => setGrant(account.instanceId, event.target.value)}
                        />
                      ) : null}
                    </div>
                  );
                })
              )}
            </fieldset>
            {showProblem && problem ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {mcpConnectorDraftProblemMessage(problem, messages)}
              </p>
            ) : error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={saving} onClick={onClose}>
            {gt("Cancel")}
          </Button>
          <Button type="submit" form={formId} disabled={saving}>
            {saving ? <Spinner className="size-3" /> : null}
            {editing ? gt("Save") : gt("Add connector")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type SignIn =
  | { readonly name: string; readonly phase: "starting" }
  | { readonly name: string; readonly phase: "ready" | "finishing"; readonly url: string }
  | {
      readonly name: string;
      readonly phase: "failed";
      readonly url: string | null;
      readonly message: string;
    };

/**
 * One connector sign-in at a time, for every account the connector grants. Counts attempts, so
 * an answer that lands after a close or a restart changes nothing.
 */
function useMcpConnectorSignIn(environmentId: EnvironmentId, onSignedIn: () => void) {
  const gt = useGT();
  const messages = useMessages();
  const start = useAtomCommand(connectors.signInStart, { reportFailure: false });
  const complete = useAtomCommand(connectors.signInComplete, { reportFailure: false });
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const attempt = useRef(0);

  const begin = async (name: string) => {
    const current = ++attempt.current;
    setSignIn({ name, phase: "starting" });
    const result = await start({ environmentId, input: { name } });
    if (current !== attempt.current) return;
    setSignIn(
      result._tag === "Failure"
        ? {
            name,
            phase: "failed",
            url: null,
            message: formatEnvironmentQueryError(result.cause, messages),
          }
        : { name, phase: "ready", url: result.value.authorizationUrl },
    );
  };

  const finish = async (name: string, url: string, callbackUrl: string) => {
    const current = attempt.current;
    setSignIn({ name, phase: "finishing", url });
    const result = await complete({ environmentId, input: { name, callbackUrl } });
    if (current !== attempt.current) return false;
    if (result._tag === "Failure") {
      setSignIn({
        name,
        phase: "failed",
        url,
        message: formatEnvironmentQueryError(result.cause, messages),
      });
      return false;
    }
    attempt.current += 1;
    setSignIn(null);
    toastManager.add({ type: "success", title: gt("Signed in to {name}", { name }) });
    onSignedIn();
    return true;
  };

  const close = () => {
    attempt.current += 1;
    setSignIn(null);
  };

  return { signIn, begin, finish, close };
}

/**
 * The user approves in a browser, then pastes back the address it lands on, which may be a
 * page on another machine that never loads.
 */
function McpConnectorSignInDialog({
  signIn,
  onRetry,
  onFinish,
  onClose,
}: {
  readonly signIn: SignIn;
  readonly onRetry: () => void;
  readonly onFinish: (url: string, callbackUrl: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  // The callback carries a one-time code, so it lives only in this dialog.
  const [callbackUrl, setCallbackUrl] = useState("");
  const url = signIn.phase === "starting" ? null : signIn.url;

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Sign in to {name}", { name: signIn.name })}</DialogTitle>
          <DialogDescription>
            <T>
              Approve access in your browser. It then opens a page that may not load: copy that
              page's address and paste it here.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn.phase === "starting" ? (
            <p className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                const pasted = callbackUrl.trim();
                if (pasted) onFinish(url, pasted);
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void ensureLocalApi().shell.openExternal(url)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              <label className="grid gap-1.5 text-sm">
                <T>Address of the page your browser opened</T>
                <Input
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={callbackUrl}
                  maxLength={8192}
                  disabled={signIn.phase === "finishing"}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
              </label>
            </form>
          ) : null}
          {signIn.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            {gt("Cancel")}
          </Button>
          {url === null && signIn.phase === "failed" ? (
            <Button onClick={onRetry}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={
                url === null || signIn.phase === "finishing" || callbackUrl.trim().length === 0
              }
            >
              {signIn.phase === "finishing" ? <Spinner className="size-3" /> : null}
              <T>Finish sign-in</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
