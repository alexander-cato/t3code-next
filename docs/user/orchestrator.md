# Orchestrator

Every project has an orchestrator. It is the place to see where the project stands and to direct its work, especially when you come back after working on something else.

## See where projects stand

**Orchestrators**, at the top of the sidebar, lists your projects. Each row shows the most pressing thing in it: chats that need you, failures, chats at work, or chats that finished and are waiting for a check. This covers every chat in the project, including the ones you started yourself.

Open a row to read a short summary of the project: what needs you, what is in progress, what was finished and what was left undone. It links to the chats it mentions.

The summary is written by your text generation model when you open the orchestrator, and again while you have it open and chats change. Projects you aren't looking at use nothing.

The orchestrator conversation shows project activity, such as chats working or CI checks pending, even while the orchestrator is idle or the summary is collapsed. Open the Hub’s **Chats** view for each chat’s current phase. **Needs you** lists questions, approvals, and other requests that need your input. Open a chat from that section to respond.

On web and desktop, open **+ → Agents** beside the orchestrator. **This chat** shows work delegated by the current conversation. **Project** opens the Hub with project chats, queued work and shared files. When only one section is available it opens directly. In the picker, press **A** for this chat or **H** for the project. Choose **Side chat** to ask a separate question.

## Direct the work

Tell the orchestrator what you want done, or ask it a question such as "what should I pick up first?". It answers questions itself and starts an agent for each piece of work. In a Git project, each agent gets its own worktree from the default branch.

Agents are ordinary chats. You can open one, message it or stop it, and the orchestrator keeps track. It gets a message when an agent finishes, fails, asks something or goes quiet. It then checks the work and tells you the result. If you press **Stop** on the orchestrator, it stays still until your next message.

Six of its agents work at once by default. Work it starts beyond that waits in a queue at the top of its panel and starts by itself when a working agent finishes. Launches using automatic thread grouping start immediately. Change the number with **Agents at once** in the panel, or tell the orchestrator. Remove a waiting item to cancel it. While the orchestrator's chat is archived, its queue waits.

To have it follow a chat you started, choose **Add to orchestrator** in that chat's menu. **Remove from orchestrator** undoes it.

## Task stages

Each agent shows how far its task has come, such as **Building 3/7**, beside its current activity. The stages are Queued, Planning, Building, Testing, In review, Done and Released. Done reads **Merged** once the agent's pull request merges.

Agents report Planning, Building and Testing as they work. Opening a pull request moves a task to In review, and merging it moves the task to Merged. No report can move a task below that. Released is never set for you: an agent sets it when asked, or you can set it yourself.

To correct a stage on web or desktop, open the agent's chat and choose a stage from the menu in its header. **Use automatic stage** clears the correction.

**Settings → Threads → Task stages** renames or hides stages, or adds your own between them. Choose a project at the top of Settings to change them for that project only. For example, you can hide Released in a project that never ships to production.

## Shared context

The orchestrator and its agents share a folder of notes, kept on the project's environment and outside your repository:

- `preferences.md`: how you want work done. Correct the orchestrator once and it adds the rule here.
- `notes.md`: the plan and what is queued, in progress and done.
- `workflows/`: steps agents can reuse, such as how to run or test the app.
- `library/`: what agents deliver besides code, such as reports, specs and research.

Open **Context** in the orchestrator's panel to read the files. You can edit them on web and desktop.

## Start over

To start a fresh conversation, delete or archive the orchestrator's chat and open the project's row again. Its agents and shared context carry over.
