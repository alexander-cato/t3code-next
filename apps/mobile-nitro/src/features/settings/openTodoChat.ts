import { type EnvironmentTodo, todoPrompt } from "@t3tools/client-runtime/state/todos";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { openAppLink, openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import {
  composerDraftsAtom,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { beginNewChat, newChatDraftAtom, selectNewChatProject } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { todosEnvironment } from "../../state/todos.ts";

/**
 * Opens the chat a to-do was handed to, or starts one: a draft in the to-do's project holding its
 * text, linked to the to-do, which moves out of the backlog. The user sends it.
 */
export async function openTodoChat(todo: EnvironmentTodo) {
  const { environmentId, projectId, threadId } = todo;
  if (threadId !== null) {
    if (
      appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !==
      null
    ) {
      openAppLink({ kind: "thread", environmentId, threadId });
      return;
    }
    await waitForComposerDraftsLoaded();
    const current = appAtomRegistry.get(newChatDraftAtom);
    const unsent =
      appAtomRegistry.get(composerDraftsAtom)[`${environmentId}:${threadId}`]?.newChat ??
      (current?.threadId === threadId ? current : undefined);
    if (unsent !== undefined) {
      appAtomRegistry.set(newChatDraftAtom, unsent);
      openNewChatWithDraft();
      return;
    }
  }
  if (projectId === null) return;
  await waitForComposerDraftsLoaded();
  beginNewChat();
  selectNewChatProject(environmentId, projectId);
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) return;
  setComposerDraftText(`${environmentId}:${draft.threadId}`, todoPrompt(todo));
  openNewChatWithDraft();
  return runAtomCommand(appAtomRegistry, todosEnvironment.update, {
    environmentId,
    input: {
      id: todo.id,
      threadId: draft.threadId,
      ...(todo.status === "backlog" ? { status: "in_progress" as const } : {}),
    },
  });
}
