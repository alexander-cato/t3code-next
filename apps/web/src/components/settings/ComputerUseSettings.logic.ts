import type {
  HostComputerUseAuditEntry,
  HostComputerUseBridge,
  HostComputerUseState,
  HostComputerUseTarget,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export function getHostComputerUseBridge(): HostComputerUseBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.hostComputerUse;
}

export function computerUseUnavailableMessage(
  hasBridge: boolean,
  state: HostComputerUseState | null,
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
): string {
  switch (operation) {
    case "start":
      return resolve(msg("Session started", { $context: "computer use activity" }));
    case "stop":
      return resolve(msg("Session stopped", { $context: "computer use activity" }));
    case "click":
      return resolve(msg("Click", { $context: "computer use activity, a mouse click" }));
    case "type":
      return resolve(msg("Typed text", { $context: "computer use activity" }));
    case "paste":
      return resolve(msg("Pasted text", { $context: "computer use activity" }));
    case "menu":
      return resolve(msg("Menu command", { $context: "computer use activity" }));
    case "preview":
      return resolve(msg("Screen preview", { $context: "computer use activity" }));
    case "agent-access":
      return resolve(msg("Agent given access", { $context: "computer use activity" }));
  }
}

export function computerUseOutcomeLabel(
  outcome: HostComputerUseAuditEntry["outcome"],
  resolve: MessageResolver = m,
): string {
  switch (outcome) {
    case "approved":
      return resolve(msg("Approved", { $context: "computer use outcome" }));
    case "denied":
      return resolve(msg("Denied", { $context: "computer use outcome" }));
    case "attempted":
      return resolve(msg("Attempted", { $context: "computer use outcome" }));
    case "completed":
      return resolve(msg("Done", { $context: "computer use outcome" }));
    case "failed":
      return resolve(msg("Failed", { $context: "computer use outcome" }));
    case "stopped":
      return resolve(msg("Stopped", { $context: "computer use outcome" }));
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
