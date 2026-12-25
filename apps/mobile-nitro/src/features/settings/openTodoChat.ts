import {
  type EnvironmentTodo,
  resolveTodoChat,
  todoPrompt,
} from "@t3tools/client-runtime/state/todos";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { openAppLink, openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { randomUUID } from "../../platform/native.ts";
import {
  composerDraftsAtom,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import {
  beginNewChat,
  creationStartedAtom,
  newChatDraftAtom,
  selectNewChatProject,
} from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { todosEnvironment } from "../../state/todos.ts";
import { showAlert } from "../../ui/uikit.ts";

/**
 * Opens the chat a to-do was handed to, or starts one: a draft in the to-do's project holding its
 * text. The user sends it. Returns the failed request, for the caller to show.
 */
export async function openTodoChat(todo: EnvironmentTodo) {
  const { environmentId } = todo;
  await waitForComposerDraftsLoaded();
  const draftOf = (threadId: ThreadId) => {
    const current = appAtomRegistry.get(newChatDraftAtom);
    return (
      appAtomRegistry.get(composerDraftsAtom)[`${environmentId}:${threadId}`]?.newChat ??
      (current?.threadId === threadId ? current : undefined)
    );
  };
  const chat = await resolveTodoChat({
    todo,
    newThreadId: () => ThreadId.make(randomUUID()),
    hasThread: (threadId) => appAtomRegistry.get(creationStartedAtom({ environmentId, threadId })),
    hasDraft: (threadId) => draftOf(threadId) !== undefined,
    startChat: (input) =>
      runAtomCommand(
        appAtomRegistry,
        todosEnvironment.startChat,
        { environmentId, input },
        { reportFailure: false },
      ),
    confirmReplace: async () =>
      (await showAlert(
        m(msg("Start a new chat?")),
        m(msg("This to-do's chat was never sent, and its draft is not on this device.")),
        [{ title: m(msg("Cancel")), style: "cancel" }, { title: m(msg("Start chat")) }],
      )) === 1,
  });
  if (chat === null) return;
  if (chat.kind === "failed") return chat.result;
  if (chat.kind === "thread") {
    openAppLink({ kind: "thread", environmentId, threadId: chat.threadId });
    return;
  }
  if (chat.kind === "draft") {
    appAtomRegistry.set(newChatDraftAtom, draftOf(chat.threadId) ?? null);
  } else {
    if (chat.todo.projectId === null) return;
    beginNewChat(chat.threadId);
    selectNewChatProject(environmentId, chat.todo.projectId);
    setComposerDraftText(`${environmentId}:${chat.threadId}`, todoPrompt(chat.todo));
  }
  openNewChatWithDraft();
}
