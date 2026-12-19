import { type EnvironmentTodo, todoPrompt } from "@t3tools/client-runtime/state/todos";
import { ThreadId } from "@t3tools/contracts";

import { uuidv4 } from "../../lib/uuid";
import { readThreadShell } from "../../state/entities";
import { todosEnvironment } from "../../state/todos";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createNewTaskDraft,
  findNewTaskDraftForThread,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

/**
 * Opens the chat a to-do was handed to, or starts one: a draft in the to-do's project holding its
 * text, linked to the to-do, which moves out of the backlog. The user sends it.
 */
export function useTodoChat() {
  const selectDetail = useSelectWorkspaceDetail();
  const update = useAtomCommand(todosEnvironment.update, "to-do delegate");
  return async (todo: EnvironmentTodo) => {
    const { environmentId, projectId } = todo;
    const linked = todo.threadId === null ? null : { environmentId, threadId: todo.threadId };
    if (linked !== null && readThreadShell(linked) !== null) {
      selectDetail({
        name: "Thread",
        params: { environmentId: String(environmentId), threadId: String(linked.threadId) },
      });
      return;
    }
    await waitForComposerDraftsLoaded();
    const [draftId, draft] = (linked && findNewTaskDraftForThread(linked)) ?? [];
    if (draftId !== undefined && draft?.project !== undefined) {
      selectDetail({
        name: "Thread",
        params: {
          draft: { environmentId, projectId: draft.project.projectId, title: todo.title, draftId },
        },
      });
      return;
    }
    if (projectId === null) return;
    const threadId = ThreadId.make(uuidv4());
    const created = createNewTaskDraft({ environmentId, projectId, threadId });
    setComposerDraftText(created, todoPrompt(todo));
    selectDetail({
      name: "Thread",
      params: { draft: { environmentId, projectId, title: todo.title, draftId: created } },
    });
    return update({
      environmentId,
      input: {
        id: todo.id,
        threadId,
        ...(todo.status === "backlog" ? { status: "in_progress" as const } : {}),
      },
    });
  };
}
