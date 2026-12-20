import { createFileRoute } from "@tanstack/react-router";

import { KanbanPage, type KanbanSearch } from "../components/kanban/KanbanPage";

export const Route = createFileRoute("/_chat/kanban")({
  validateSearch: (raw: Record<string, unknown>): KanbanSearch =>
    raw.new === "todo" ? { new: "todo" } : {},
  component: KanbanPage,
});
