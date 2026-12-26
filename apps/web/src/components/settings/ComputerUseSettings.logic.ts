import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage, linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import type {
  HostComputerUseAuditEntry,
  HostComputerUseBridge,
  HostComputerUseState,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const SHAREABLE_THREADS_SHOWN = 8;

export function getHostComputerUseBridge(): HostComputerUseBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.hostComputerUse;
}

export function computerUseUnavailableMessage(
  hasBridge: boolean,
  state: HostComputerUseState | null,
  resolve: MessageResolver = mSource,
): string | undefined {
  if (!hasBridge) {
    return typeof window !== "undefined" && window.desktopBridge
      ? resolve(msg("Update the desktop app to use computer use."))
      : resolve(msg("Only available in the desktop app on a Mac."));
  }
  if (state && !state.available)
    return resolve(msg("Computer use needs the desktop app on a Mac."));
  return undefined;
}

export type ComputerUsePermission = keyof HostComputerUseState["permissions"];

export function missingComputerUsePermissions(
  state: HostComputerUseState | null,
): ReadonlyArray<ComputerUsePermission> {
  if (!state) return [];
  return (["accessibility", "screenRecording"] as const).filter(
    (permission) => !state.permissions[permission],
  );
}

/** App name, then the window title when the app gives one. Both are the app's own text. */
export function computerUseTargetLabel(target: HostComputerUseTarget): string {
  const title = target.title.trim();
  return title && title !== target.name ? `${target.name} · ${title}` : target.name;
}

export function computerUseOperationLabel(
  operation: HostComputerUseAuditEntry["operation"],
  resolve: MessageResolver = mSource,
): string {
  switch (operation) {
    case "start":
      return resolve(msg({ context: "computer use activity" })`Session started`);
    case "stop":
      return resolve(msg({ context: "computer use activity" })`Session stopped`);
    case "click":
      return resolve(msg({ context: "computer use activity, a mouse click" })`Click`);
    case "type":
      return resolve(msg({ context: "computer use activity" })`Typed text`);
    case "paste":
      return resolve(msg({ context: "computer use activity" })`Pasted text`);
    case "menu":
      return resolve(msg({ context: "computer use activity" })`Menu command`);
    case "key":
      return resolve(msg({ context: "computer use activity, a keyboard key press" })`Key press`);
    case "scroll":
      return resolve(msg({ context: "computer use activity" })`Scroll`);
    case "preview":
      return resolve(msg({ context: "computer use activity" })`Screen preview`);
    case "agent-access":
      return resolve(msg({ context: "computer use activity" })`Agent given access`);
  }
}

export function computerUseOutcomeLabel(
  outcome: HostComputerUseAuditEntry["outcome"],
  resolve: MessageResolver = mSource,
): string {
  switch (outcome) {
    case "approved":
      return resolve(msg({ context: "computer use outcome" })`Approved`);
    case "denied":
      return resolve(msg({ context: "computer use outcome" })`Denied`);
    case "attempted":
      return resolve(msg({ context: "computer use outcome" })`Attempted`);
    case "completed":
      return resolve(msg({ context: "computer use outcome" })`Done`);
    case "failed":
      return resolve(msg({ context: "computer use outcome" })`Failed`);
    case "stopped":
      return resolve(msg({ context: "computer use outcome" })`Stopped`);
  }
}

export function computerUseOutcomeVariant(
  outcome: HostComputerUseAuditEntry["outcome"],
): "success" | "error" | "warning" | "secondary" {
  switch (outcome) {
    case "approved":
    case "completed":
      return "success";
    case "denied":
    case "failed":
      return "error";
    case "stopped":
      return "warning";
    case "attempted":
      return "secondary";
  }
}

/** The session the page shows; one that has passed its expiry is already over. */
export function liveComputerUseSession(
  state: HostComputerUseState | null,
  nowMs: number,
): HostComputerUseState["session"] {
  const session = state?.session ?? null;
  if (!session) return null;
  const expiresAt = Date.parse(session.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= nowMs ? null : session;
}

/**
 * Threads on the server this app launched, newest first. No other server can use a share, so
 * threads in remote environments, or in a background service the app only connects to, are never
 * offered.
 */
export function shareableComputerUseThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  launchedEnvironmentId: EnvironmentId | null,
): ReadonlyArray<EnvironmentThreadShell> {
  if (launchedEnvironmentId === null) return [];
  return threads
    .filter(
      (thread) =>
        thread.environmentId === launchedEnvironmentId &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        !(thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin)) &&
        isListedThreadLineage(thread.lineage),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, SHAREABLE_THREADS_SHOWN);
}
