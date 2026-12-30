# Orchestrator

Use **Global orchestrator** to catch up across projects on one environment. Ask what shipped, what needs your input or which changes still need verification. Each environment has its own conversation. You can also ask it for work in any project. Open a project’s orchestrator to direct the agents responsible for that project.

## Find a project’s tasks

Open **Work** beside a project chat, in the project menu or from the command palette. On mobile, choose **Work** in the chat header or the project’s actions. You can do this before you’ve opened an orchestrator.

Search current and older work together by title, owner, branch, pull request, next action or delivery evidence. Use the page arrows to go further back. The list includes tasks you started yourself, agents and queued launches. The same list includes open chats without tracked tasks. Child agents appear with their parent conversation. Side chats stay separate.

The line under the title says how many requests need you and how much shipped today. Questions and approvals that need you come first, under **Needs you**. Answer them there with the original options or a reply of your own. A question about several tasks is listed once. Below them is blocked work, then the work under way, then **Waiting** and **Finished**. A short waiting list stays open. Otherwise both stay collapsed until you open them or search.

Each task says one thing beside its title: how long it has been building, how many checks have finished, who reviews it, when a usage limit resets or what it waits for. The logos show the agents on it, including an agent that reviews or checks it. A task that starts when another finishes hangs under that task, marked **Next** or **Then**.

The circle beside a task fills as its stage advances, and a dashed circle means no stage was reported. Select a task to see its details and open its chat. On a wide window or an iPad the details open beside the list. Use the arrow keys to move through the list. A queued launch opens the project orchestrator that owns the queue. You can find snoozed work here without waking it. To resume an archived chat, unarchive it first. Stopping or archiving work doesn’t confirm that it shipped.

## See where projects stand

Open **Work** in the global or project orchestrator to see what needs attention.

The global orchestrator lists every project with the same rows. Requests from all projects come first, each with its project's name. Each project then shows its blocked and working tasks, and one line for what waits there. Projects where nothing moves are named in a line at the end.

The **⋯** menu holds the rest. **Finished work and history** searches past work, and recently delivered items highlight outcomes with evidence. **Shared files** opens the orchestrator's Context folder. **Show background activity** is there too, and a project orchestrator also has **Agents at once**.

### Web and desktop

Project summaries start collapsed. Choose **Summary** (the chevron beside **Work** on narrow screens) to see a project summary with links to the chats it mentions. While it’s expanded, your text generation model refreshes the summary as chats change, at most once every 15 minutes. Choose **Hide summary** to stop watching it.

Answer the orchestrator’s questions above the message box. Use the arrows to switch questions without losing a draft. **Needs you** lists other requests, including approvals and questions from agents. Answer in place where available or open the source chat.

Choose **Work** above the message box to see active chats and checks. A task that waits for another is listed under the task it follows, so you can read a chain without leaving the list.

The conversation keeps replies, results and requests for your attention in view. Routine reports between agents stay out of the conversation. Choose **Show background activity** in the **⋯** menu of **Work** to inspect those reports and the steps the lead took. Turn it off there to return to the conversation. Manage agents and their queue in **Work**.

On web and desktop, open **+ → Work** beside the orchestrator. Work brings project chats, queued work, agents and shared files into one surface. Press **A** for this chat's agents, **H** for the project Hub, or **K** for project work when those shortcuts are shown. Choose **Side chat** to ask a separate question.

## Direct the work

Ask the global orchestrator a question and it answers in the conversation. Ask for a change in one project and it starts a task there. The task is an ordinary chat in that project, which you can open and steer. When it finishes or needs a decision, the global orchestrator tells you in the same conversation. Follow up there at any time, even after you’ve moved on to something else. A task uses the project’s default model unless you name another, so you can choose a less expensive model for the global orchestrator without changing the one that does the work. It also starts with the project’s default access, but never more than the global orchestrator has. If the two differ, the global orchestrator tells you the task ended and links to it, without repeating what it said.

For larger work, or work a project’s lead already owns, it hands the request to that lead and tells you when the result is back. It also tells you if the lead goes idle without an answer, or if an answer has to wait because the lead is snoozed, stopped or at a usage limit. For a change spanning an API and a client, for example, the client work can wait for the verified API change. Ask for a combined check before delivery.

You can keep writing while work runs. The lead handles quick answers and delegates longer investigations, reviews, builds and verification. In a Git project, agents normally get their own worktrees from the default branch.

**Send** passes a message to the lead during its current turn when the provider supports it. If sending could interrupt the turn or decline a pending request, the composer warns you. **Queue** saves the message for the next turn. Your chat’s steer or queue setting still controls the default. Once the lead reads a follow-up, it looks like any other message.

Agents are ordinary chats. You can open one, message it or stop it, and the orchestrator keeps track. It gets a message when an agent finishes, fails, asks something or goes quiet. If an agent stops for good, for example at a usage limit with no resume scheduled, it hears once and gets the reason. Closing an agent’s chat doesn’t lose its result. It starts the next steps you authorized as soon as their prerequisites are ready. It checks how the changes work together and sends gaps back to the agents before reporting the result. If you press **Stop** on the orchestrator, it stays still until your next message.

Six of its agents work at once by default. Additional launches wait for a free slot. A task with an outstanding prerequisite waits for it too. Automatic thread grouping bypasses the concurrency limit but still waits for prerequisites and approvals. Change the number with **Agents at once** in the **⋯** menu of **Work**, or tell the orchestrator. Remove a waiting item to cancel it. While the orchestrator's chat is archived, its queue waits.

To have it follow a chat you started, choose **Add to orchestrator** in that chat's menu. **Remove from orchestrator** undoes it.

If a tracked task ends early, the lead can follow up with its owner within the scope you authorized. Repeated attempts are bounded. Waiting on checks, an external dependency or an approval keeps the task visible. Provider resets follow your existing automatic resume settings.

Agents can reserve a device, VM, exclusive display or heavy build slot across projects in the same environment. Reservations coordinate participating agents. They do not prevent unrelated programs from using the machine. Releasing a reservation leaves the resource running unless the agent also requests cleanup of a session it started.

Build reservations are for native app builds, full test suites and packaged builds. Formatting, lint, scoped type checks and focused tests run without one. Builds start in the order they were requested. A second build can run beside the first when there is enough free disk for both to finish and the machine has processor time and memory to spare. Two native builds never overlap. When CCode can't measure the machine, as on Windows, one build runs at a time. If disk space runs low, every active build is told to pause.

Each heavy build gets its own output folder in CCode's data folder, and CCode deletes it when the reservation ends. **Repositories inside the folder are deleted too, with any uncommitted or unpushed work.** Agents that need the output can ask to keep it.

CCode keeps a build folder when:

- An agent asked to keep it.
- A program has files in it open.
- It is tied to a Git worktree or repository outside it, or another disk or folder is mounted in it.
- Its top level has something named `.git`, `worktree`, `worktrees`, `library`, `report`, `reports`, `userdata`, `backup`, `backups`, `snapshot`, `snapshots`, `vm`, `vms`, `devices` or `CoreSimulator`, a CleanShot capture, or a virtual machine or disk image (`.vmwarevm`, `.pvm`, `.utm`, `.avd` or `.sparsebundle`). Upper and lower case count the same, and these names have no effect deeper inside.
- Something in it changed while CCode was checking it.
- CCode cannot check or delete it. It tries again later, waiting longer each time.

To check for open files, CCode uses `lsof`. Where that is missing, as on Windows, it deletes no build folders.

The file `why-these-folders-remain.txt` beside the folders says which ones remain and why. If no build reservation names a folder, CCode lists it there with the date it will go: 7 days after CCode found it or something in it last changed, whichever is later. Rename the folder to keep it.

## Task stages

Each agent shows how far its task has come, such as **Building 3/7**, beside its current activity. The stages are Queued, Planning, Building, Testing, In review, Done and Released. Done reads **Merged** once the agent's pull request merges.

Agents report Planning, Building and Testing as they work. Opening a pull request moves a task to In review, and merging it moves the task to Merged. No report can move a task below that. An agent can report Released when asked, or you can set it yourself.

Describe the result you need. For example, “Install this release on my test phone and check that I can sign in.” A merge leaves that task open. The installation and the check on the named phone each need evidence. Open the task to see what was recorded. Stage numbers show the order of the project’s steps, not a percentage of the effort.

To count a merge, link the pull request to the task’s chat. Earlier evidence and pull requests don’t automatically complete a new task in the same chat. If an earlier merge belongs to the new task, ask the project orchestrator to verify and record that pull request. Pausing and resuming the same task keeps its evidence.

To correct a stage on web or desktop, open the agent's chat and choose a stage from the menu in its header. **Use automatic stage** clears the correction.

**Settings → Threads → Task stages** renames or hides stages, or adds your own between them. Choose a project at the top of Settings to change them for that project only. For example, you can hide Released in a project that never ships to production.

## Shared context

Use **Context** in the global orchestrator for preferences that apply across this environment. Use the project orchestrator’s `preferences.md` for conventions specific to that project. Keep one-time constraints with the task. A preference never grants permission to merge, release or install a change.

Each project also has a shared folder outside the repository. The plan and progress live in the project's task list. The orchestrator keeps `notes.md` for standing decisions and architecture notes, `workflows/` for repeatable steps, and `library/` for deliverables such as reports and specs. Read these files in the project’s **Context** view. You can edit them on web and desktop.

## Start over

To start a fresh conversation, delete or archive the orchestrator's chat and open the project's row again. Its agents and shared context carry over.
