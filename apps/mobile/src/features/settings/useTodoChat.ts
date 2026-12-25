import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentTodo,
  resolveTodoChat,
  todoPrompt,
} from "@t3tools/client-runtime/state/todos";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { todosEnvironment } from "../../state/todos";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createNewTaskDraft,
  findNewTaskDraftForThread,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { threadOutboxManager } from "../../state/thread-outbox";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

/**
 * Opens the chat a to-do was handed to, or starts one: a draft in the to-do's project holding its
 * text. The user sends it. Returns the failed request, for the caller to show.
 */
export function useTodoChat() {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const startChat = useAtomCommand(todosEnvironment.startChat, {
    label: "to-do chat",
    reportFailure: false,
  });
  return async (todo: EnvironmentTodo) => {
    const { environmentId } = todo;
    const refOf = (threadId: ThreadId) => scopeThreadRef(environmentId, threadId);
    const openDraft = (draftId: string, projectId: NonNullable<EnvironmentTodo["projectId"]>) =>
      selectDetail({
        name: "Thread",
        params: { draft: { environmentId, projectId, title: todo.title, draftId } },
      });
    await waitForComposerDraftsLoaded();
    const chat = await resolveTodoChat({
      todo,
      newThreadId: () => ThreadId.make(uuidv4()),
      // A chat still in the outbox has left its draft and has not reached the server.
      hasThread: (threadId) =>
        readThreadShell(refOf(threadId)) !== null ||
        (appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[
          scopedThreadKey(refOf(threadId))
        ]?.length ?? 0) > 0,
      hasDraft: (threadId) => findNewTaskDraftForThread(refOf(threadId)) !== undefined,
      startChat: (input) => startChat({ environmentId, input }),
      confirmReplace: () =>
        new Promise((resolve) =>
          Dialog.alert(
            gt`Start a new chat?`,
            gt`This to-do's chat was never sent, and its draft is not on this device.`,
            [
              { text: gt`Cancel`, style: "cancel", onPress: () => resolve(false) },
              { text: gt`Start chat`, onPress: () => resolve(true) },
            ],
            { onDismiss: () => resolve(false) },
          ),
        ),
    });
    if (chat === null) return;
    if (chat.kind === "failed") return chat.result;
    if (chat.kind === "thread") {
      selectDetail({
        name: "Thread",
        params: { environmentId: String(environmentId), threadId: String(chat.threadId) },
      });
    } else if (chat.kind === "draft") {
      const [draftId, draft] = findNewTaskDraftForThread(refOf(chat.threadId)) ?? [];
      if (draftId !== undefined && draft?.project !== undefined) {
        openDraft(draftId, draft.project.projectId);
      }
    } else if (chat.todo.projectId !== null) {
      const { projectId } = chat.todo;
      const draftId = createNewTaskDraft({ environmentId, projectId, threadId: chat.threadId });
      setComposerDraftText(draftId, todoPrompt(chat.todo));
      openDraft(draftId, projectId);
    }
  };
}
