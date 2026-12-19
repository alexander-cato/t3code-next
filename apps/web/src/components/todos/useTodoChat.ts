import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentTodo,
  resolveTodoChat,
  todoPrompt,
} from "@t3tools/client-runtime/state/todos";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { newThreadId } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { readThreadShell } from "~/state/entities";
import { todosEnvironment } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";

/**
 * Opens the chat a to-do was handed to, or starts one: a draft in the to-do's project holding its
 * title and notes. The user sends it.
 */
export function useTodoChat() {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const startChat = useAtomCommand(todosEnvironment.startChat, "to-do chat");
  return async (todo: EnvironmentTodo) => {
    const { environmentId } = todo;
    const draftOf = (threadId: Parameters<typeof scopeThreadRef>[1]) =>
      useComposerDraftStore.getState().getDraftIdByRef(scopeThreadRef(environmentId, threadId));
    const chat = await resolveTodoChat({
      todo,
      newThreadId,
      hasThread: (threadId) => readThreadShell(scopeThreadRef(environmentId, threadId)) !== null,
      hasDraft: (threadId) => draftOf(threadId) !== null,
      startChat: (input) => startChat({ environmentId, input }),
      confirmReplace: async () =>
        (await readLocalApi()?.dialogs.confirm(
          [
            gt`Start a new chat?`,
            gt`This to-do's chat was never sent, and its draft is not on this device.`,
          ].join("\n"),
        )) === true,
    });
    if (chat === null) return;
    if (chat.kind === "thread") {
      await navigate({
        to: "/$environmentId/$threadId",
        params: scopeThreadRef(environmentId, chat.threadId),
      });
    } else if (chat.kind === "draft") {
      const draftId = draftOf(chat.threadId);
      if (draftId !== null) await navigate({ to: "/draft/$draftId", params: { draftId } });
    } else if (chat.kind === "new" && chat.todo.projectId !== null) {
      await handleNewThread(scopeProjectRef(environmentId, chat.todo.projectId), {
        prompt: todoPrompt(chat.todo),
        threadId: chat.threadId,
      });
    }
  };
}
