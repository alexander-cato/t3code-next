import { useAtomValue } from "@effect/atom-react";
import { webMcpDocument } from "@t3tools/client-runtime/preview-web-mcp";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { PreviewWebMcpAccessInput } from "@t3tools/contracts/mcpConnectors";
import { useGT, useMessages } from "gt-react";
import { BlocksIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "~/localApi";
import { formatEnvironmentQueryError } from "~/state/query";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";

/**
 * Lets the user, never an agent, approve the tools a page declares (WebMCP) for the document on
 * screen in a server tab. The streamed snapshot says whether it is approved; the server ends
 * approval on navigation, reload, revoke from any client, or another tab's grant.
 */
export function PreviewWebMcpControl({
  environmentId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: PreviewSessionSnapshot | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(previewEnvironment.webMcpAccess.permissionAtom(environmentId));
  const access = useAtomCommand(previewEnvironment.webMcpAccess, { reportFailure: false });
  const [pendingDocumentId, setPendingDocumentId] = useState<string | null>(null);
  const page = allowed ? webMcpDocument(snapshot) : null;
  if (snapshot === null || page === null) return null;
  const pending = pendingDocumentId === page.documentId;

  const change = async (action: "grant" | "revoke") => {
    // Captured before the confirmation, so a grant can only reach the document the user saw.
    const { documentId, origin } = page;
    if (action === "grant") {
      const confirmed = await ensureLocalApi()
        .dialogs.confirm(
          gt`Let agents in this thread use the tools ${{ origin }} offers on this page? Approval ends when the page navigates or reloads, or when you approve another tab.`,
        )
        .catch(() => false);
      if (!confirmed) return;
    }
    setPendingDocumentId(documentId);
    const result = await access({
      environmentId,
      input: {
        threadId: snapshot.threadId as PreviewWebMcpAccessInput["threadId"],
        tabId: snapshot.tabId,
        action,
        documentId,
        ...(action === "grant" ? { origin } : {}),
      },
    });
    setPendingDocumentId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          action === "grant" ? gt`Couldn't allow page tools` : gt`Couldn't turn off page tools`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  return page.approved ? (
    <SharedTooltipTrigger
      render={
        <Button
          variant="secondary"
          size="xs"
          type="button"
          aria-pressed
          disabled={pending}
          onClick={() => void change("revoke")}
        />
      }
      label={gt`Agents can use tools from ${{ origin: page.origin }}. Click to turn them off.`}
    >
      <BlocksIcon />
      {gt`Page tools on`}
    </SharedTooltipTrigger>
  ) : (
    <SharedTooltipTrigger
      render={
        <Button
          variant="ghost"
          size="icon-xs"
          type="button"
          aria-pressed={false}
          aria-label={gt`Allow page tools`}
          disabled={pending}
          onClick={() => void change("grant")}
        />
      }
      label={gt`Let agents use the tools this page offers`}
    >
      <BlocksIcon />
    </SharedTooltipTrigger>
  );
}
