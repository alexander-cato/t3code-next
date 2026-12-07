# Orchestrator

Every project has an orchestrator: one chat that plans work and hands it to up to 8 worker chats at once. Workers share your instructions, a memory file and a library of notes.

## Open it

Choose **Orchestrator** at the top of any chat in the project, or run **Open orchestrator** from the command palette. On mobile, it is in the chat's header or its **More actions** menu. The chat is created the first time you open it, and no agent runs until you send a message.

Tell it what you want done. It answers questions itself and queues the rest as tasks. When a task it queued finishes or gets stuck, it gets a message and carries on.

Each worker in a Git project gets its own worktree, so workers don't edit the same files or your main checkout.

## Tasks and to-dos

The **Workers** panel beside the chat lists every task. You can add your own:

- **Add to queue** starts the task as soon as a worker is free.
- **Save as to-do** keeps it on the list until you choose **Queue**.

The orchestrator isn't messaged about tasks you add yourself. Once a worker starts, **Open worker chat** opens its thread. If you message a worker directly, you take it over and the orchestrator stops managing it.

## When a worker gets stuck

If a worker never starts, its task is sent again. If it goes quiet, it gets a nudge, then a retry. After two failed recoveries the task moves to **Waiting on you** with the reason. Choose **Try again**, **Stop**, or open the worker chat to see what happened.

## Memory and library

**Memory** is what the orchestrator and its workers have learned about the project. Workers read it before they start. **Library** holds named notes.

Both belong to the project and are kept on its environment, outside your repository. Open either one and choose **History** to read or restore an earlier version. If a worker saved a change after you started editing, saving reports a conflict. Choose **Reload** to see the newer version.

## Pause or start over

**Pause** stops new workers from starting. Running workers finish, and the queue is kept.

To start a fresh conversation, delete the orchestrator chat and open it again. Tasks, memory, library and settings carry over.
