# CCloud jobs

An agent can run a check, build or other command in a throwaway CCloud sandbox instead of on your computer. Ask for it in the chat, for example: "Run the tests in CCloud." Agents in scheduled tasks can do the same.

CCloud sandboxes must be set up for the project on the machine your chat runs on. Until then, the agent says so and runs nothing.

## What is sent

The sandbox gets an exact copy of the chat's files: the current commit plus your staged and unstaged edits. Nothing is sent when:

- a new file is not in Git yet and the agent did not say whether to include it
- a file seems to hold a key, token or password, even if it is already pushed
- a file you asked for is ignored by Git

The branch's commits are never sent. A command that compares with the main branch gets one copy of the files as they were when your branch left main, and one as they are now.

A repository can name files that no job needs in [`t3.json`](./t3-json.md).

## Permission

A command in a sandbox has no network, and none can be allowed yet. Packages are installed before it starts. A sandbox has a time limit and fixed CPU, memory and disk. The agent asks you first when a job needs more than that, or when the project has used its daily minutes that need no permission.

## Follow a job

Running jobs show in the thread details on web and desktop, and above the message box on your phone. Open one for its log, files and preview, or to cancel it. On your phone, finished jobs are under **More actions → CCloud jobs**.

A job keeps going if you close CCode, and the chat gets one message when it ends.

- **Passed** and **Failed** are results of the command, on files CCloud confirmed were the ones sent.
- **No result** and **Unknown** are neither. The sandbox stopped early, or CCloud can no longer say what happened. Run the job again.

A preview opens a page the job serves. It is private and closes when the job ends or its time is up. The page can't keep you signed in: CCode passes no cookies to or from it.
