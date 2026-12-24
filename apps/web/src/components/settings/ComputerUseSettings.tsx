import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import type {
  HostComputerUseAuditEntry,
  HostComputerUseBridge,
  HostComputerUsePreview,
  HostComputerUseSession,
  HostComputerUseState,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AppWindowIcon,
  CheckIcon,
  CircleOffIcon,
  ClipboardCopyIcon,
  OctagonXIcon,
  RefreshCwIcon,
  Share2Icon,
} from "lucide-react";
import { getMessages, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useVisibleThreadShells } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { formatShortTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  computerUseOperationLabel,
  computerUseOutcomeLabel,
  computerUseOutcomeVariant,
  computerUseTargetLabel,
  computerUseUnavailableMessage,
  getHostComputerUseBridge,
  liveComputerUseSession,
  missingComputerUsePermissions,
  shareableComputerUseThreads,
  type ComputerUsePermission,
} from "./ComputerUseSettings.logic";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsUnavailableGroup,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const SESSION_REFRESH_MS = 2000;
const PREVIEW_INTERVAL_MS = 1000;
const AUDIT_ROWS_SHOWN = 50;

function errorText(error: unknown, m: MessageResolver): string {
  return thrownErrorMessage(error, m) ?? (error instanceof Error ? error.message : String(error));
}

export function ComputerUseSettings() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const bridge = getHostComputerUseBridge();
  const [state, setState] = useState<HostComputerUseState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [audit, setAudit] = useState<ReadonlyArray<HostComputerUseAuditEntry>>([]);
  const [busy, setBusy] = useState<"enable" | "start" | "stop" | null>(null);
  const [targets, setTargets] = useState<ReadonlyArray<HostComputerUseTarget> | null>(null);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const readId = useRef(0);

  // Only the newest read lands, so a slow answer cannot bring back a session that just ended.
  const refresh = async (activeBridge: HostComputerUseBridge) => {
    const id = ++readId.current;
    try {
      const [nextState, nextAudit] = await Promise.all([
        activeBridge.getState(),
        activeBridge.audit(),
      ]);
      if (id !== readId.current) return;
      setState(nextState);
      setAudit(nextAudit);
      setLoadError(null);
      setNowMs(Date.now());
    } catch (error) {
      if (id === readId.current) setLoadError(errorText(error, messages));
    }
  };

  const refreshNow = useEffectEvent(() => {
    if (bridge) void refresh(bridge);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the desktop's computer-use state on load and on focus, since permissions change in System Settings
  useEffect(() => {
    if (!bridge) return;
    const onFocus = () => refreshNow();
    onFocus();
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      readId.current++;
    };
  }, [bridge]);

  const session = liveComputerUseSession(state, nowMs);
  const sessionId = session?.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop has no state event; while a session runs, re-read it so expiry and the emergency stop show
  useEffect(() => {
    if (!bridge || sessionId === null) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshNow();
    }, SESSION_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [bridge, sessionId]);

  const unavailableMessage = computerUseUnavailableMessage(Boolean(bridge), state, messages);
  const available = Boolean(bridge) && state?.available === true;
  const enabled = state?.enabled === true;
  const missingPermissions = missingComputerUsePermissions(state);
  const ready = available && enabled && missingPermissions.length === 0;

  const setEnabled = async (next: boolean) => {
    if (!bridge || busy) return;
    setBusy("enable");
    try {
      setState(await bridge.setEnabled(next));
      await refresh(bridge);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: next ? gt`Couldn't turn on computer use` : gt`Couldn't turn off computer use`,
        description: errorText(error, messages),
      });
    }
    setBusy(null);
  };

  const openPermissions = async (permission: ComputerUsePermission) => {
    if (!bridge) return;
    try {
      await bridge.openPermissions(permission);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't open System Settings`,
        description: errorText(error, messages),
      });
    }
  };

  const loadTargets = async () => {
    if (!bridge) return;
    setTargets(null);
    setTargetsError(null);
    try {
      setTargets(await bridge.listTargets());
    } catch (error) {
      setTargetsError(errorText(error, messages));
    }
  };

  const start = async (target: HostComputerUseTarget) => {
    if (!bridge || busy) return;
    setBusy("start");
    try {
      const started = await bridge.start(target);
      if (!started) {
        toastManager.add({
          type: "info",
          title: gt`Session not approved`,
          description: gt`Nothing on this Mac was controlled.`,
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't start a session`,
        description: errorText(error, messages),
      });
    }
    await refresh(bridge);
    setBusy(null);
  };

  const stop = async () => {
    if (!bridge || busy === "stop") return;
    setBusy("stop");
    try {
      await bridge.stop();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't stop the session`,
        description: gt`${{ error: errorText(error, messages) }} Press Command-Shift-Escape to stop it from any app.`,
      });
    }
    await refresh(bridge);
    setBusy(null);
  };

  return (
    <SettingsPageContainer>
      <SettingsSection id="computer-use" title={gt`Computer use`}>
        <SettingsUnavailableGroup message={unavailableMessage}>
          <SettingsRow
            {...setting("computer-use-enabled")}
            description={gt`Let agents click, type and use menus in one Mac window you approve. Each session asks first.`}
            status={
              loadError
                ? gt`Couldn't check computer use. ${{ error: loadError }}`
                : busy === "enable"
                  ? gt`Updating…`
                  : undefined
            }
            control={
              <Switch
                checked={enabled}
                disabled={!available || busy !== null}
                aria-label={gt`Allow computer use`}
                onCheckedChange={(checked) => void setEnabled(checked)}
              />
            }
          />
          {available && enabled ? (
            <>
              <PermissionRow
                id="computer-use-accessibility"
                title={gt`Accessibility`}
                description={gt`Needed to click, type and open menus.`}
                granted={state?.permissions.accessibility === true}
                onOpen={() => void openPermissions("accessibility")}
              />
              <PermissionRow
                id="computer-use-screen-recording"
                title={gt`Screen Recording`}
                description={gt`Needed to show you and the agent what the window looks like.`}
                granted={state?.permissions.screenRecording === true}
                onOpen={() => void openPermissions("screenRecording")}
              />
            </>
          ) : null}
        </SettingsUnavailableGroup>
      </SettingsSection>

      {available && enabled ? (
        <SettingsSection
          id="computer-use-session"
          title={gt`Session`}
          headerAction={
            session ? null : (
              <Menu
                onOpenChange={(open) => {
                  if (open) void loadTargets();
                }}
              >
                <MenuTrigger
                  render={<Button size="xs" variant="outline" />}
                  disabled={!ready || busy !== null}
                >
                  {busy === "start" ? <Spinner className="size-3" /> : <AppWindowIcon />}
                  {busy === "start" ? gt`Waiting for approval…` : gt`Choose a window…`}
                </MenuTrigger>
                <MenuPopup align="end" className="max-w-96">
                  {targetsError ? (
                    <MenuItem disabled>{targetsError}</MenuItem>
                  ) : targets === null ? (
                    <MenuItem disabled>
                      <T>Looking for windows…</T>
                    </MenuItem>
                  ) : targets.length === 0 ? (
                    <MenuItem disabled>
                      <T>No windows to control</T>
                    </MenuItem>
                  ) : (
                    targets.map((target) => (
                      <MenuItem
                        key={`${target.pid}:${target.windowId}`}
                        onClick={() => void start(target)}
                      >
                        <span className="truncate">{computerUseTargetLabel(target)}</span>
                      </MenuItem>
                    ))
                  )}
                </MenuPopup>
              </Menu>
            )
          }
        >
          {session && bridge ? (
            <ActiveSession
              bridge={bridge}
              session={session}
              nowMs={nowMs}
              stopping={busy === "stop"}
              onStop={() => void stop()}
              onChanged={() => void refresh(bridge)}
            />
          ) : (
            <SettingsRow
              title={gt`No session`}
              description={
                ready
                  ? gt`Choose a window to start one. macOS asks you to approve it, and it ends when it expires or you stop it.`
                  : gt`Allow both permissions above to start a session.`
              }
            />
          )}
        </SettingsSection>
      ) : null}

      {bridge && available ? (
        <SettingsSection
          id="computer-use-activity"
          title={gt`Activity`}
          headerAction={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Refresh activity`}
              onClick={() => void refresh(bridge)}
            >
              <RefreshCwIcon />
            </Button>
          }
        >
          {audit.length === 0 ? (
            <SettingsRow
              title={gt`No activity yet`}
              description={gt`Every session and action on this Mac is recorded here.`}
            />
          ) : (
            <AuditList entries={audit.slice(0, AUDIT_ROWS_SHOWN)} />
          )}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

function PermissionRow({
  id,
  title,
  description,
  granted,
  onOpen,
}: {
  id: string;
  title: string;
  description: string;
  granted: boolean;
  onOpen: () => void;
}) {
  const gt = useGT();
  return (
    <SettingsRow
      id={id}
      title={title}
      description={description}
      control={
        granted ? (
          <Badge variant="success">{gt({ context: "macOS permission state" })`Allowed`}</Badge>
        ) : (
          <Button size="xs" variant="outline" onClick={onOpen}>
            <T>Open System Settings</T>
          </Button>
        )
      }
    />
  );
}

function ActiveSession({
  bridge,
  session,
  nowMs,
  stopping,
  onStop,
  onChanged,
}: {
  bridge: HostComputerUseBridge;
  session: HostComputerUseSession;
  nowMs: number;
  stopping: boolean;
  onStop: () => void;
  onChanged: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [sharing, setSharing] = useState(false);
  const threads = shareableComputerUseThreads(
    useVisibleThreadShells(),
    useAtomValue(primaryEnvironmentIdAtom),
  );
  const sharedTitle =
    threads.find((thread) => thread.id === session.threadId)?.title ?? gt`another thread`;
  const shareWithThread = async (thread: EnvironmentThreadShell) => {
    if (!bridge.shareWithThread || sharing) return;
    setSharing(true);
    try {
      const shared = await bridge.shareWithThread({
        sessionId: session.id,
        threadId: thread.id,
        threadTitle: thread.title,
      });
      if (shared) {
        toastManager.add({
          type: "success",
          title: gt`Shared with “${{ title: thread.title }}”`,
          description: gt`Its agent can now look at and use this window with its computer tools.`,
        });
      } else {
        toastManager.add({ type: "info", title: gt`Session not shared` });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't share the session`,
        description: errorText(error, messages),
      });
    }
    setSharing(false);
    onChanged();
  };
  const stopSharing = async () => {
    if (!bridge.stopSharing || sharing) return;
    setSharing(true);
    try {
      await bridge.stopSharing(session.id);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't stop sharing`,
        description: errorText(error, messages),
      });
    }
    setSharing(false);
    onChanged();
  };
  // The instructions carry this session's local access, so they go straight to the clipboard
  // on a click and are never kept in state.
  const copyAgentInstructions = async () => {
    if (!bridge.agentInstructions || sharing) return;
    setSharing(true);
    try {
      const instructions = await bridge.agentInstructions(session.id);
      if (instructions === null) {
        toastManager.add({ type: "info", title: gt`Instructions not shared` });
      } else {
        await navigator.clipboard.writeText(instructions);
        toastManager.add({
          type: "success",
          title: gt`Agent instructions copied`,
          description: gt`Paste them into the agent's chat. They work only for this session.`,
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't copy agent instructions`,
        description: errorText(error, messages),
      });
    }
    setSharing(false);
  };
  return (
    <>
      <SettingsRow
        title={computerUseTargetLabel(session.target)}
        description={
          session.threadId
            ? gt`Shared with “${{ title: sharedTitle }}”. ${{ expiry: formatExpiresInLabel(session.expiresAt, nowMs, messages) }}. Bring this window to the front to let the agent use it.`
            : gt`${{ expiry: formatExpiresInLabel(session.expiresAt, nowMs, messages) }}. Bring this window to the front to let the agent use it.`
        }
        status={
          <T>
            Stop from any app with{" "}
            <KbdGroup>
              <Kbd>⌘</Kbd>
              <Kbd>⇧</Kbd>
              <Kbd>Esc</Kbd>
            </KbdGroup>
          </T>
        }
        control={
          <>
            {bridge.shareWithThread ? (
              <Menu>
                <MenuTrigger
                  render={<Button size="xs" variant="outline" />}
                  disabled={sharing || stopping}
                >
                  {sharing ? <Spinner className="size-3" /> : <Share2Icon />}
                  <T>Share with agent</T>
                </MenuTrigger>
                <MenuPopup align="end" className="max-w-80">
                  <MenuGroup>
                    <MenuGroupLabel>
                      <T>Threads on this Mac</T>
                    </MenuGroupLabel>
                    {threads.length === 0 ? (
                      <MenuItem disabled>
                        <T>No threads yet</T>
                      </MenuItem>
                    ) : (
                      threads.map((thread) => (
                        <MenuItem key={thread.id} onClick={() => void shareWithThread(thread)}>
                          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                          {thread.id === session.threadId ? <CheckIcon /> : null}
                        </MenuItem>
                      ))
                    )}
                  </MenuGroup>
                  <MenuSeparator />
                  {bridge.stopSharing && session.threadId ? (
                    <MenuItem onClick={() => void stopSharing()}>
                      <CircleOffIcon />
                      <T>Stop sharing with this thread</T>
                    </MenuItem>
                  ) : null}
                  <MenuItem onClick={() => void copyAgentInstructions()}>
                    <ClipboardCopyIcon />
                    <T>Copy instructions for another agent</T>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : bridge.agentInstructions ? (
              <Button
                size="xs"
                variant="outline"
                disabled={sharing || stopping}
                onClick={() => void copyAgentInstructions()}
              >
                {sharing ? <Spinner className="size-3" /> : <ClipboardCopyIcon />}
                <T>Copy agent instructions</T>
              </Button>
            ) : null}
            <Button size="xs" variant="destructive" disabled={stopping} onClick={onStop}>
              {stopping ? <Spinner className="size-3" /> : <OctagonXIcon />}
              {gt({ context: "stop the computer use session" })`Stop`}
            </Button>
          </>
        }
      />
      <SessionPreview bridge={bridge} sessionId={session.id} onFailed={onChanged} />
    </>
  );
}

function SessionPreview({
  bridge,
  sessionId,
  onFailed,
}: {
  bridge: HostComputerUseBridge;
  sessionId: string;
  onFailed: () => void;
}) {
  const gt = useGT();
  const [preview, setPreview] = useState<HostComputerUsePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Closing the window ends the session from outside this page, so a failed read checks it again.
  const failed = useEffectEvent(onFailed);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the desktop's window capture about once a second while the page is visible; the next read waits for the last
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const next = await bridge.preview(sessionId);
          if (cancelled) return;
          setPreview(next);
          setError(null);
        } catch (cause) {
          const m = await getMessages();
          if (cancelled) return;
          setError(errorText(cause, m));
          failed();
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), PREVIEW_INTERVAL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bridge, sessionId]);

  return (
    <div className="px-3 py-3 sm:px-4">
      {preview ? (
        <img
          src={preview.dataUrl}
          width={preview.width}
          height={preview.height}
          alt={gt`Live view of the controlled window`}
          className="h-auto max-h-[28rem] w-full rounded-md border border-border/60 bg-muted/30 object-contain"
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md border border-dashed border-border/60 text-xs text-muted-foreground">
          {error ?? gt`Loading live view…`}
        </div>
      )}
      {preview && error ? (
        <p className="mt-2 text-xs text-muted-foreground">
          <T>
            Live view paused: <Var>{error}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}

function AuditList({ entries }: { entries: ReadonlyArray<HostComputerUseAuditEntry> }) {
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <ul className="divide-y divide-border/50">
      {entries.map((entry) => (
        <li
          key={`${entry.at}:${entry.sessionId}:${entry.operation}:${entry.outcome}`}
          className="flex items-center gap-3 px-3 py-2 text-xs sm:px-4"
        >
          <time dateTime={entry.at} className="w-16 shrink-0 text-muted-foreground tabular-nums">
            {formatShortTimestamp(entry.at, timestampFormat)}
          </time>
          <span className="min-w-0 flex-1 truncate">
            <span className="text-foreground">
              {computerUseOperationLabel(entry.operation, messages)}
            </span>
            <span className="text-muted-foreground"> · {entry.bundleId}</span>
          </span>
          <Badge size="sm" variant={computerUseOutcomeVariant(entry.outcome)}>
            {computerUseOutcomeLabel(entry.outcome, messages)}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
