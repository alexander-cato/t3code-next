import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type EnvironmentTodo, todoPrompt } from "@t3tools/client-runtime/state/todos";
import { useNavigate } from "@tanstack/react-router";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { todosEnvironment } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";

/**
 * Opens the chat a to-do was delegated to, or starts one: a draft in the to-do's project holding
 * its title and notes, linked to the to-do, which moves out of the backlog. The user sends it.
 */
export function useTodoChat() {
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const update = useAtomCommand(todosEnvironment.update, "to-do delegate");
  return async (todo: EnvironmentTodo, thread: EnvironmentThreadShell | undefined) => {
    if (thread !== undefined) {
      await navigate({
        to: "/$environmentId/$threadId",
        params: scopeThreadRef(thread.environmentId, thread.id),
      });
      return;
    }
    // Reopen the draft this to-do already started, rather than starting a second one.
    const draftId =
      todo.threadId === null
        ? null
        : useComposerDraftStore
            .getState()
            .getDraftIdByRef(scopeThreadRef(todo.environmentId, todo.threadId));
    if (draftId !== null) {
      await navigate({ to: "/draft/$draftId", params: { draftId } });
      return;
    }
    if (todo.projectId === null) return;
    const opened = await handleNewThread(scopeProjectRef(todo.environmentId, todo.projectId), {
      prompt: todoPrompt(todo),
    });
    if (opened === null) return;
    if (todo.threadId === opened.threadId && todo.status !== "backlog") return;
    await update({
      environmentId: todo.environmentId,
      input: {
        id: todo.id,
        threadId: opened.threadId,
        ...(todo.status === "backlog" ? { status: "in_progress" as const } : {}),
      },
    });
  };
}
