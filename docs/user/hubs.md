# Hubs

A Hub turns one chat into a coordinator. It hands tasks to up to 8 worker chats at once and queues the rest. Workers share your instructions, a memory file and a library of notes.

## Start a Hub

1. Open the chat that should coordinate the work.
2. Open the right panel's **+** menu and choose **Hub**, or run **Open Hub** from the command palette.
3. Pick how many workers may run at once, add the instructions every worker should follow, and choose **Start Hub**.

Side chats and subagent chats can't become Hubs.

## Tasks and to-dos

Each task has a title, a prompt and the model that should do it.

- **Add to queue** starts the task as soon as a worker is free.
- **Save as to-do** keeps it on the list until you choose **Queue**.

Agents can add and update the Hub's tasks too, so you can also ask the coordinator chat to plan the work.

Once a worker starts, **Open worker chat** opens its thread beside the Hub. Use that chat to steer or stop the work.

## When a worker gets stuck

The Hub checks on its workers. If a worker never starts, the Hub sends the task again. If a worker goes quiet, the Hub nudges it, then retries. After two failed recoveries the task moves to **Waiting on you** with the reason. Choose **Try again** to send it to its worker once more, **Stop** to give up on it, or open the worker chat to see what happened.

## Memory and library

**Memory** is a `MEMORY.md` file of what the Hub has learned. Workers read it before they start and add to it as they go. It's a file in the coordinator chat's workspace, at `.t3-hubs/<folder>/MEMORY.md`.

**Library** holds named notes for the workers. T3 Code keeps saved notes and their history on the environment, outside the workspace, so they don't show up as changes in your repository. A note that already exists in the workspace as `.t3-hubs/<folder>/Library/<name>.md` is read from there until its first save from the Hub.

The Library keeps every saved change to a note. Open a note and choose **History** to read an earlier version. **Restore this version** saves that text as the newest version, so the version it replaces stays in the history.

If a worker saved a file after you started editing it, saving reports a conflict instead of overwriting their change. Choose **Reload** to see the newer version.

## Pause a Hub

**Pause** stops new workers from starting. Running workers finish their tasks, and the queue and history are kept. Choose **Resume** to continue.
