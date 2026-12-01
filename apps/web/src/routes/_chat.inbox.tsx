import { createFileRoute } from "@tanstack/react-router";

import { InboxPage, type InboxSearch } from "../components/inbox/InboxPage";

export const Route = createFileRoute("/_chat/inbox")({
  validateSearch: (raw: Record<string, unknown>): InboxSearch =>
    raw.tab === "recaps" ? { tab: "recaps" } : {},
  component: InboxPage,
});
