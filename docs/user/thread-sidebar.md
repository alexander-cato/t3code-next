# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so CCode blocks branch switches while one is running.

## Filter the thread list

On web and desktop, open **Projects** beside Search. If you have multiple environments, expand **All environments** and uncheck the ones you want to hide. This also hides their drafts and search results. Check **All environments** to show everything again.

The app remembers your choices on this device. New environments appear by default. If you hide the last environment that contains your selected project, the filter switches to **All projects**. If you uncheck every environment, the app remembers the project and restores it when you select an environment that contains it.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last mode. See [how CCode chooses the model](composer.md#custom-models-and-defaults).

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your CCode data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to make the folder a project in place. To start a repository, choose **Initialize Git** in [Git actions](./source-control.md#show-git-actions).

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Send and go to next** (web/desktop): Press the same shortcut in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, CCode pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by CCode. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Finished** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Projects you're using**: A project stays under **Active** for 7 days after your last message in it, even when nothing is running. Agent messages and scheduled runs don't count. Pinned projects always stay there.
- **Undo** (web/desktop): Unpinning, finishing, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are finished. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a finished group's name creates a separate group.

- **Add threads** (web/desktop): Open a thread's sidebar menu and choose **Add to group…**. When the menu has more organize actions, it is under **Organize**. In the dialog, pick a group, or type a name and click **Create group**. **Remove from group** takes a thread out.
- **Add threads** (mobile): Long press a thread and open **More** (iOS) or **More → Organize** (Android). **Add to group** lists the groups to join and **New group…**, which asks for a name. When there is no group to join, **Add to group…** asks for a name right away. For a thread already in a group, **More → Group** (iOS) lists the other groups, **New group…**, and **Remove from group**; on Android, **Move to group** and **Remove from group** show.
- **Add several threads** (web/desktop): Select the threads and right-click one of them. Choose **Add to group**, then pick a group or **New group…**. When there is no group to join, **Add to group…** opens the same dialog. In both menus, **Add** becomes **Move** when the thread, or any selected thread, is already in a group.
- **Start a thread in a group**: Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group. In **Active**, groups list above ungrouped threads.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: On web and desktop, grouped rows follow your sidebar row settings and show the provider icon without the model name. On mobile, rows show only the details that differ between the group's threads.
- **Collapse a group**: Click or tap its heading. Groups in **Snoozed** and **Finished** start collapsed. On web and desktop, a collapsed group shows its most urgent thread status in place of the count. Mobile shows a status dot. Working and waiting threads take priority over unread results. The thread you have open stays visible. Each device remembers which groups you opened or closed.
- **Act on the group**: Right-click the group's heading or open its **⋯** menu (web/desktop), or long press the heading or tap its **⋯** (mobile). It ungroups the group's threads, or opens **Edit group** to change its name and icon. Pin, finish, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Finished** lists a large group one page at a time: a count such as **10+** means more of the group's finished threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and finished threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Finished and archived threads do not count, and a thread that waits on you stays awake.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile cannot drag threads or add several selected threads to a group; use web or desktop for those. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older finished threads this device has not loaded.

## Finish, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Finish**  | Task is done for now | Moves to **Finished**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).  |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

> Tip: If a scheduled task targets a thread, finish it instead of archiving—archiving causes scheduled runs to fail.

### Finishing rules and hooks

- **Automatic finishing** runs even while your apps are closed. By default, the server finishes a thread after 7 days of inactivity or when [its PR](#link-a-pull-request) merges. A PR closed without merging keeps its thread open. Active work, pending questions or approvals, and background work the agent is waiting for block automatic finishment. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**. When an agent merges a PR or is woken by its merge, it can keep the thread open if work or a question for you is left.
- **Per-thread override**: Click the thread's title above the chat → **Auto-finish behavior → Never** to exempt a single thread.
- **Drag-to-finish** (web/desktop): Press and drag down/up from a thread's **Finish**, **Reopen**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline finish/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on finish**: Enable **Run in the thread's worktree when the thread is finished** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Finish button selects the threads below it; releasing finishes all of them and the Finished count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an open thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it.

Merging or closing a PR can finish the thread if you opened it there, checked it out there, or linked it yourself. This also applies to other PRs in the same stack. While any linked PR is open, merging or closing another PR cannot finish the thread.

An agent can also designate a PR for review when it launches a dedicated thread. That PR can finish the review thread even in a separate worktree. A fork keeps the PR link but loses the review designation. Asking for a review in an existing thread or having the agent link a PR for context doesn’t give it that designation.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy link** in the thread menu (or **Copy thread** on mobile) to force a thread link, or **Copy other → Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**). If the provider refuses a scheduled resume without giving a new reset time, CCode retries after 2, 5, and 15 minutes. Choose **Cancel auto-resume** or stop the thread to cancel the next retry.
- **Subagents**: Follow delegated work in the conversation or tap the agent count beside the collapsed work duration on mobile. On web and desktop, you can also use the **Subagents** list in thread details or the right panel’s **Agents** tab. When both sections appear, choose **This chat** for child workers or **Project** for project chats. With proactive panels enabled, the tab opens automatically when a new subagent starts. After you dismiss it, it stays closed until another subagent starts or you reopen it. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only. Message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows. [Git actions](./source-control.md#show-git-actions) is hidden by default on web and desktop.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible. On narrow windows, subagents open in the main view.

Open the parent chat’s thread details to find running and completed **Subagents**. In an orchestrator chat, this includes workers it started. Scroll the list to see more, then select a name to reopen its tab. Closing the tab leaves the agent running.

**Subagents** is on by default, even when **Lineage** is hidden. Right-click the card to show or hide **Subagents**, **Lineage**, and **Side chats** separately.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

### Split view and tabs (web/desktop)

- **Split view**: Right-click a thread in the sidebar and choose **Open in split view**, drag it onto the right or bottom edge of any pane, or press `mod+\` to open your next tab or last visited thread beside the current one. Drag the divider (or focus it and use the arrow keys) to resize. Narrow windows show only the panes that fit; the rest come back when the window is wider.
- **Browser, terminal, and Changes panes**: Right-click an open tab in the right panel and choose **Split right** or **Split below**. Split again to build a layout with both rows and columns. The panes come back when you return to that thread. Use **Return to right panel** in a pane's header to move the tab back.
- **In a pane**: Type and send as usual. Click the pane's title to make it the main thread; its old place goes to the thread you were in. Diffs and terminals open in the main view, so opening one from a pane makes that pane the main thread.
- **Tabs**: Choose **Open in new tab** from a thread's menu, or drag it onto the top of the chat. Each tab shows the thread's status. Moving to another thread replaces the current tab, as in a browser. Cycle tabs with `mod+alt+]` / `mod+alt+[` (also `Ctrl+Tab` on desktop); middle-click or **×** closes one.

### What needs you

Open **Needs you** in the sidebar or press `mod+shift+y` from any chat. It lists everything waiting on you, approvals first, then questions. Answer them there without leaving your chat. Use `J` to skip an item for now and `K` to go back. Skipping leaves the request open. Press `Esc` to return to your chat.

For a single choice, click an answer or press its displayed number to send it immediately. You can also type a custom answer when the question allows one. For groups or multiple selections, review your choices and select **Submit answers**. Approvals have no number keys, so you cannot approve one by accident while answering questions.

Some things can only be handled in their chat: private secret and link requests, sign-ins, guest requests, stuck subagents, ready plans and failures that need your attention. Other failures stay in the thread history. Items that need their chat come last in the list, and **Open chat** takes you there. A subagent that stops making progress after automatic recovery shows on its parent thread with the cause, **Open worker**, and **Stop worker** (on mobile, in the status pill above the composer). Snoozed threads stay out of the list until they wake.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**. Then choose **Pop out into window** from the thread's title menu, its right-click menu in the sidebar, or the command palette. You can also bind a key to `thread.popout`. The thread opens in its own window, so you can keep it on another screen while you work in the main window.

- A pop-out shows one thread with its thread details, terminal, and right panel. Files, diffs, pull requests, and commands you open or run there stay in that window. It has no thread list.
- To bring a thread back, choose **Return to main window** from the pop-out's title menu, or **Bring back here** in the main window. Closing the pop-out also returns the thread, and leaves the main window where it is. A running turn and open terminals continue.
- When you follow a link to another thread from a pop-out, its own window comes forward if it has one. Otherwise, the thread opens in the main window. A quote takes you to the quoted text in the window that shows it.
- New threads, Settings, and the command palette open in the main window. The pop-out stays open.
- A browser tab that the desktop app hosts stays in the main window. Its tab in the pop-out offers **Return to main window to view browser**. Side chats and other threads opened as right-panel tabs show again when the thread returns.
- Pop-outs close with the main window.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message or an HTML preview in the chat and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- Side chats stay in their original project. To continue in another project, choose **Fork from this response** under a reply, then move the new thread. On web and desktop, **Context from** links back to the thread that supplied the side chat's context.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.
- **Model and expiry**: **Settings → Chat → Side chat model** starts every side chat on one model instead of the parent's. **Archive idle side chats after** archives side chats nobody has used for that long; restore one from **Settings → Archived threads**.

## Selected text

Select text in a response to **Cite** it in the composer, ask about it in a new **Side chat**, or start a **New chat** in the same project that quotes it.

## Notes, pins and links

Each thread has a note and a list of pinned messages, kept on the machine that runs the thread so every device you connect sees them.

- **Open** (web/desktop): Choose **Notes** from the right panel's **+** menu or the command palette. On mobile, choose **Notes** from a thread's menu.
- **Pin** (web/desktop): Click the pin under a message. Click a pinned message in **Notes** to jump to it.
- **Link threads**: Type `[[` and pick a thread to link it by title. The linked thread lists this one under **Linked from**. Renaming a thread breaks links to its old title.

## Inbox and daily recaps

**Inbox** in the sidebar or command palette lists requests that need your input across connected machines. Open **Global orchestrator** for one environment’s work in progress, ready items and history. Choose **Project tasks** from a project’s menu to search its current, snoozed and past work together.

Open **Recaps** and click **Save today's recap** to keep a summary of the day's threads on each machine. Saving again the same day updates that day's recap.

## To-dos and the Kanban board

To-dos are your own list of things to get to. They are separate from the work agents are doing: a to-do runs nothing until you start a chat from it, and agents' own steps never appear as to-dos.

On web and desktop, to-dos are the cards with a checkbox on **Kanban**, next to your chats. Add one with **New to-do**: a title, and optionally notes, a project, a priority, and a due day. On mobile, open **Settings > Your to-dos**.

Choose **Start chat** from a to-do's menu to open a draft in its project holding the to-do's text. Send the draft to start the agent. The to-do stays linked to that chat, so choosing **Open chat** later returns to it, even if you archived it. An unsent draft stays on the device where you started it; from another device, CCode asks before starting a new chat instead.

Tick the checkbox to finish a to-do, and clear it to reopen. Drag a card to another column, or use its menu, to move it. Delete a to-do from its menu on mobile, or from its editor on web and desktop. The 50 most recently finished to-dos are listed first; choose **Show older to-dos** for the rest.

On web and desktop, to-dos due today or earlier also appear in **Inbox**.

To-dos are kept on each server you connect to. You can also ask an agent to add, update, or tidy them for you. Agents working for another computer through a linked environment can't see them.

## Export a thread

Send `/export` in the composer, or choose **Export thread as ZIP** from the command palette (on mobile, **Export as ZIP** from a thread's menu). The ZIP holds `thread.md` to read and `thread.json` with the full timeline, notes and pins. Very long threads may be too large to export.
