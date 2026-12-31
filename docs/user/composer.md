# Messages and context

Use the composer to send prompts, attach files, reference threads or pull requests, invoke skills, and steer or queue follow-ups.

## Limits and large pastes

- **Message length**: Up to 120,000 characters.
- **Large pastes**: Pasting 32 KiB+ of text (or any paste that would exceed the message limit) turns it into a text-file attachment so it doesn't bloat the prompt. Use `Cmd+Shift+V` (Apple) or `Ctrl+Shift+V` (Windows/Linux) to paste inline instead.

## Formatting

The composer renders Markdown live as you type and reveals raw markers when your cursor enters styled text. The agent receives the exact Markdown you typed.

- Disable live styling, list continuation and nesting, and wrapping of selected text in **Settings → Chat → Rich text composer**.
- Standard Markdown triggers (`- `, `1. `, `- [ ] `, `> `, `# `, `---`, and ` ``` ` + Enter) create lists, quotes, headings, rules, and code blocks.
- In lists/quotes, `Shift+Enter` continues (or exits on an empty line), and `Tab` / `Shift+Tab` indents or outdents.
- In code blocks, `Enter` keeps indentation, `Tab` / `Shift+Tab` indents selected lines, and closing ` ``` ` + Enter (or two blank lines) exits the block.

## Attach files

Attach up to **100 files** per message:

- **Images**: Up to 10 MiB each, 80 MiB total per message. HEIC/HEIF photos are converted to JPEG, and oversized photos are resized automatically.
- **Other files (including videos)**: Up to 50 MiB each (subject to environment limits). On web and desktop, you can attach files up to 2 GiB each on this computer or over a direct LAN or Tailscale connection. Video attachments pass a file path. Only [Antigravity](./providers-antigravity.md#skills-and-attachments) sends supported videos natively to Gemini models.

Files upload to the environment's machine as soon as you attach them, and all uploads must finish before sending. Provider and model limits still apply.

- **Web and desktop**: Drag, paste, or pick files. Reloading before an upload finishes requires re-attaching.
- **Mobile**: Pick files, share into CCode via the system share sheet, or drag images in Android split screen.

In the desktop app, when the thread's environment runs on this computer, drag a
folder onto the composer or choose **Folder…** from the attach button to add its
path. Nothing is uploaded, so there is no size limit; the agent reads the folder
in place.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

Choose your default follow-up behavior in **Settings → Chat → Follow-up behavior** (per client):

- **Queue**: Holds the message on the server for the next turn.
- **Steer**: Injects the message into the running turn (when supported by the agent).

Shortcuts while a turn is running:

- **Opposite action**: `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) uses the non-default action. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`. On mobile, long-press the send button or use `Cmd/Ctrl+Return` on a hardware keyboard.
- **Send oldest queued message now**: `Ctrl+Enter` sends the first queued message immediately outside the terminal and other text inputs (including while typing in the composer on macOS, or when the composer is empty on Windows/Linux). `Cmd+Shift+Enter` (macOS) or `Ctrl+Shift+Enter` (Windows/Linux) works from anywhere outside the terminal, including while typing in the composer. Remap `thread.steerQueuedMessage` in **Settings → Keybindings**.

- **Edit most recently queued message**: `Option+Up` (macOS) or `Alt+Up` (Windows/Linux) at the start of the composer (`thread.editQueuedMessage`).

Slash commands (such as `/compact` or `/context`) wait for the current turn to finish rather than steering into it. [Goal](#goals) commands are the exception.

## Queue messages offline on mobile

Mobile keeps local copies of draft attachments so you can preview them and queue messages offline. Uploads resume on reconnect, and drafts/queued messages survive app restarts and CCloud sign-out (restored when signing back into the same account).

## Custom models and defaults

- **New thread model**: New threads use the project's default model, or the environment's if the project has none or its provider is turned off. Set either in **Settings → Threads** on web or desktop. With no default set, web and desktop reuse the current thread's model or your last pick, and mobile reuses the last model you picked for a new thread. If there is nothing to reuse, CCode chooses a model automatically.
- **Remembered options**: CCode remembers the options you last used with a model. Leaving reasoning level or service tier unset uses the provider's default.
- **Custom models**: Add unlisted models under **Models** on a provider's page in **Settings → Providers** (not supported for Antigravity, which uses its account catalog).
- **Rename a built-in model across all clients**: Add an entry in the server's `userdata/settings.json`:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Quote an assistant response

- On **web and desktop**, select text in an assistant message or an expanded proposed plan and type an optional comment. **Cite** adds the quote to your current draft. Press **Tab** or **Shift+Tab** to switch destinations. On desktop, **Cmd+1**, **Cmd+2**, and **Cmd+3** (**Ctrl** on Windows and Linux) select **Cite**, **Ask in side chat**, and **New chat** when available. Browsers may reserve these number shortcuts for their own tabs. Press **Enter** to add the quote to the chosen draft, **Shift+Enter** for a new line, or **Esc** to cancel. Press **F6** to move from the comment to actions such as **Copy quote** and **Read from here**, then press **F6** again to return. **Cmd+C** (**Ctrl+C**) copies the quote while the comment is empty. Click the pencil on a saved quote chip to edit its comment, or click the chip to jump back to the source.
- In an HTML preview in chat, select text and choose **Cite** to add it to your draft.
- **Mobile**: Long-press an assistant response or proposed plan, select text, and tap **Cite**. In an HTML preview in the chat, select text and tap the **Cite** button that appears. Tap a quote chip to edit its comment, remove it, or jump to the source.

Quoted text and comments count toward the message length limit and are preserved across copy/paste and [stashed prompts](#prompt-stash).

## Recall a sent prompt

On web and desktop, press `ArrowUp` in an empty composer to recall earlier prompts in the thread. Older prompts load as you reach them. Press `ArrowDown` to move forward. Recall restores prompt text along with thread and machine mentions. Editing a recalled prompt turns it into a normal draft.

## Suggested next prompt

After a turn completes on Claude, Codex, Cursor, OpenCode, or Antigravity, the empty composer shows a predicted next message. It is on by default. Turn it off in **Settings → Threads → Suggest next prompt** (web and desktop). Changing it applies immediately to that environment, and each environment keeps its own setting.

- Press `Tab` or `Right Arrow` to accept or `Escape` to dismiss. Typing replaces it. On mobile, type a space in the empty composer to accept.
- CCode asks a small model from the same provider account for the prediction, such as a Haiku, Mini, or Flash model. Each one is a short extra request on that account, and it sends only an excerpt of your last message and the reply. A provider with no small model, or for OpenCode none from the same provider as the thread's model, shows no suggestion.
- It follows a message you typed, not a `/` command, and needs the thread to have a workspace. Threads run by another agent (such as delegated subagents) get none.
- A suggestion that takes longer than about 12 seconds is dropped, and sending again cancels it.
- Some setups show no suggestion even with a small model: Antigravity with global hooks or MCP servers, and Cursor with a custom sandbox configuration.

## Edit an earlier prompt

Choose **Edit** under your message on web or desktop, or tap the pencil on mobile. You can start editing while CCode is still starting or working. Your composer draft stays separate. Cancel the edit to leave the conversation and current turn alone.

The editor tells you how your change will be sent before you confirm it.

- **Save edit** replaces a message that the provider has yet to receive. Only your revision goes to the provider.
- **Send correction** sends a labelled revision to the current turn and keeps the original. The provider may have read the original already. A running tool might stop.
- **Queue correction** adds the revision after work already in progress. The original may run first. Open questions and approvals stay open. Use the queue to edit or cancel the correction.
- **Send as follow-up** adds a new message when the turn finishes during editing or the original cannot be safely replaced. Attachments and references stay with your revision unless you remove their labels.
- **Edit and resend** replaces the prompt and removes later messages from the conversation after you confirm. Your workspace files stay as they are.

If the connection drops, check the thread for your revision. CCode keeps unconfirmed edits above the composer and won’t send them again automatically. Choose **Review edit** to check what was saved. When the composer is empty, choose **Restore draft** to bring the edit back without sending it. If a file is unavailable, you can restore the rest and reattach the missing file.

If a correction is paused after a restart, review it before sending it as a follow-up. Starting that correction leaves other paused messages waiting until you choose **Resume**.

For attachments, context, or file restoration, on web and desktop select **Edit from here** under a sent message to rewind the conversation to before that message and return it to the composer:

- **Revert and keep changes**: Rewinds the conversation only.
- **Revert files too**: Restores workspace files to the checkpoint before that message (including your own edits). Only available for worktree threads when no other thread or active session shares that directory.

Rewinding removes later messages from the active thread and provider history (requires provider rewind support), but cannot undo external actions or separate provider memory.

## Prompt stash

On web and desktop, press `Cmd+S` (macOS) or `Ctrl+S` (Windows/Linux) to stash the current draft and its attachments (wait for uploads to finish first). Press the same shortcut in an empty composer to restore the stash (or open the stash menu if you have multiple).

- Holds up to 100 prompts in browser storage; stashes are never auto-deleted.
- Stashes with uploaded files must be restored in their original environment. Uploads expire after 24 hours; use **Attach again** or remove expired files before sending.

## Read replies aloud

Choose a speech provider in **Settings → Voice → Read aloud**, then use **Read aloud**
beside a completed assistant reply. Select it again to stop playback. Leaving the
thread stops it; on mobile, screens opened over the thread, such as a file preview, keep it
reading. Code blocks are skipped by default.

The paragraph and the word being read are highlighted, and the thread scrolls along until
you scroll away. ElevenLabs reports when each word is spoken. For Grok TTS, OpenRouter and local
models, the highlighted word is an estimate unless you download **Word timing** (about 200 MB) in
**Settings → Voice → Read aloud**. With it, your environment lines the reply's words up with the
audio, and reading picked up at a word starts right on it rather than at its sentence. Words not
written in the Latin alphabet are still estimated.

While a reply is read, a small player above the composer pauses, stops, and changes the speed,
and brings you back to the word being read after you scroll away. Click or tap any word in the
reply to continue reading from it. You can also select text in a reply and choose **Read from
here**.

System voices run on your device. Grok TTS, OpenRouter, and ElevenLabs send the reply text
through your selected environment and use API billing. They share the API keys saved for dictation. Choose a model and
voice, then use the preview to try it. For OpenRouter, you can choose **Sign in with OpenRouter**
instead of pasting a key: OpenRouter creates a key for your environment after you approve it. If
your environment isn't reachable over HTTPS or on this computer, OpenRouter shows a code to paste
back into CCode instead.

**Local model** reads replies on your selected environment, so the text never leaves it.
Download a model once from the same settings page. After a CCode update, the first playback
may need an internet connection to update the speech engine. It reuses your downloaded models.
The list starts filtered to your language, so clear the filter to see every model.
Kokoro (about 220 MB) is the default, with natural English voices plus Spanish, French, Hindi,
Italian, and Portuguese. Qwen3-TTS 1.7B (about 2.8 GB) sounds the most natural and reads numbers
and units best in ten languages, but needs a GPU and about 7 GB of memory; Qwen3-TTS 0.6B (about
2 GB) is close behind and lighter. Tiny models such as Kale TTS, Piper, Kitten TTS Mini, and
Pocket TTS stay fast without a GPU, while the largest need a GPU and several gigabytes of memory.
Models with recorded voices imitate speakers from LibriTTS-R audiobook recordings. A few models
are licensed for non-commercial use only, and their descriptions say so. Like dictation models,
they reuse a copy already in the Hugging Face cache, and on web or desktop you can paste the path
of a copy elsewhere and choose **Use existing**. Local models use the GPU through Metal on Apple silicon Macs and Vulkan on Windows
and Linux, and run on macOS, Windows, and Linux with glibc 2.28 or newer.

On mobile, **Background playback** allows speech to continue while the app is in the background.

## Voice input

Dictate into the composer with the microphone button or `mod+shift+d` (web and desktop). Audio stays on-device or goes only to an environment/provider you explicitly choose in **Settings → Voice**. See [Voice input](./voice-input.md) for setup, mobile dictation, and microphone priority.

## Queued messages

Queued messages appear at the end of the thread (web/desktop) or above the composer (mobile). From a queued message you can:

- **Send now**: Injects it immediately into a running turn (or moves a slash command to the front of the queue). If the turn is still starting, the message sends once it starts. If the turn is stuck, stop it, then choose **Send now** again. If you stop it while its worktree is still being created, retry the setup or choose a workspace first.
- **Edit** opens the message and its attachments without losing your existing draft. While a question is open, you can edit the queued message in a separate editor without answering the question. On web and desktop, you can also click queued text to edit it in place. Press Escape to cancel.
- **Remove**: Cancels the queued message.

On web and desktop, a message marked **Waiting to be read** has already been sent to the provider. Click your message or choose **Edit** to review the available correction options. Press Escape to cancel. The original stays in the conversation.

If you stop the agent, the server restarts, or you use **Edit from here** on a turn that hit a usage limit, queued messages pause in order. Click **Resume** in an empty composer (or send a new message) to continue. When the provider supports native continuation, **Resume** continues without sending a new prompt.

If automatic recovery was cancelled before a turn started, choose **Retry queue** to send your waiting messages in order. This won’t restart the cancelled turn. If the connection dropped and **Retry queue** is missing, reopen the thread after reconnecting.

If a restart interrupts `/compact` and [**Continue threads after restarts**](./updating.md#continue-threads-after-restarts) is on, CCode retries the compaction. Once it succeeds, messages that were waiting for it send in order. Messages you had already paused stay paused.

## Commands and skills

Type `/` for commands or `$` for skills from the selected environment and provider.

Type `:skill-name` to use the same skill picker as a text expander on web, desktop, or mobile. Choosing a local skill inserts its instructions into your draft, without the YAML metadata. Edit or remove the text before sending; the skill file stays available for reuse. Unreadable or truncated files leave your draft unchanged. Remote-only skills still use `$` invocation.

- Skills also appear in the `/` menu unless you disable **Settings → Chat → Show skills in slash menu** (under Advanced).
- Commands must start the message, except `/model` and `$` skills, which work on any line.
- `/fork` opens a new thread with the conversation through the last completed agent reply.
- `/compact` reduces context usage when supported by the provider.
- `/clear` starts a fresh provider session in the same thread (earlier messages and diffs stay visible above a **New session** divider).
- `/debug <problem>` asks the agent to reproduce the problem, find its cause, and verify a fix. It works with every provider.
- On Claude, `/design <brief>` makes an HTML design preview and `/slides <brief>` an HTML slide deck. If your Claude Code version has its own `/design` or `/slides`, that runs. Otherwise CCode asks Claude to save one standalone HTML file (inline styles, no scripts) in the thread's workspace, using the thread's usual file permissions. When the turn saves an HTML, SVG, PDF, or PPTX file in the workspace, an **Open design preview** or **Open slide deck** link follows the reply and opens it in the preview panel (web and desktop) or the file viewer (mobile). CCode's version needs a workspace, and its reply says so when Claude saved no file.
- After adding or changing skills, plugins, or MCP servers, run **Restart agent session** from the command palette so your next message picks up the new config.
- Turn on **Settings → Appearance → Thread details → Context window** to view reported context usage. For automatic idle compaction on Claude, see [compact long conversations](./providers-claude.md#compact-long-conversations).

### Manage skills across tools

**Settings → Skills** on web and desktop manages the skill catalog on the selected
environment: `~/.agents/skills/skills`, one folder with a `SKILL.md` per skill. Turning a
tool on links the skill into that tool's own skills folder, and turning it off removes the
link. This covers CCode's providers, Devin when you add it from the ACP Registry, and other
installed tools such as Gemini CLI, Copilot, Goose, Junie, Warp, and Windsurf.

- **Install** takes a git repository or a GitHub folder link and copies the skills you pick
  into the catalog. **Check for updates** compares each installed skill with its source;
  updating replaces local edits.
- **Scenarios** are saved sets of links. Switching relinks every tool to match, and while a
  scenario is active, toggles also change it.
- A skill a tool keeps in its own folder stays as it is. Copy it into the catalog to share it.
  Deleting a skill removes the catalog copy and its links, never a tool's own copy.
- If you used skills-manager.app, **Import** brings over its sources and scenarios once and
  keeps your links. Quit skills-manager.app afterwards so the two don't change the same links.
- When the catalog is a git repository, **Back up to git** commits and pushes it shortly after
  each change. If another machine pushed first, its changes are pulled in before pushing. Import
  turns this on when the catalog already has a remote. Commits use the repository's git settings,
  including commit signing.

The server also checks sources for updates and backs up edits made outside CCode every 12
hours while it runs.

Sources and scenarios are saved in the catalog's `.t3-skills.json`. Skills inside a project,
such as `.claude/skills`, are not managed here.

## Goals

Send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working toward it. Write the goal as an outcome the agent can check, since it starts turns on its own until the goal is met.

Codex, Claude, OpenCode 2.2.5+, and recent Antigravity versions run goals themselves. An external OpenCode server needs version 2.2.5 or later because it cannot report completion to CCode. Switching to an external OpenCode server pauses a goal CCode keeps. Switch back to resume it, or set a new native goal there.

For providers without native goals that can report completion, CCode keeps the goal on the thread:

- After each turn that ends well, CCode starts another one. It waits for queued messages, open questions, background work, delegated tasks, and watched pull requests. If that wait ends without another turn, CCode checks the goal again.
- The goal ends when the agent reports it achieved. It stops as blocked when the agent reports a blocker three turns in a row, and pauses after 25 automatic turns. The goal row shows the agent's last report and why a goal paused.
- Stopping the agent pauses the goal. So does a failed turn, Plan mode, or a held message queue. Send `/goal resume` to continue.
- After a server restart, goals continue only if **Continue after restart** is enabled. Any recovery turn goes first. If recovery cannot continue, the goal pauses and shows Resume instead of starting fresh work.
- A usage limit stops the goal until you resume it, or until CCode continues the thread after the reset or on another account.
- You can send messages while a goal is active. The agent answers, then goes back to the goal.
- The goal stays on the thread when you switch providers, unless you set a new one there. Before starting a goal CCode keeps, clear any active native goal with its original provider. Forks and delegated tasks start without their parent's goal.

Commands:

- `/goal` shows the current goal; `/goal clear` removes it.
- `/goal pause` and `/goal resume` work on Codex, OpenCode, and goals CCode keeps. The goal row above the composer has the same controls.
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal. A queued new goal replaces the old one when its turn starts.

## Context in your message

Attached context—files, terminal excerpts, diff/file review comments, preview annotations, pull requests, and threads—appears as inline chips at your cursor. Click a chip to inspect or open its source; copy/paste and [Prompt stash](#prompt-stash) preserve chips across drafts.

- **Pull requests (`#`)**: On web and desktop, type `#` to browse recent PRs in the current repository (linked PRs appear first), type digits to match by number, or type a word to search by text.
- **Threads (`@`)**: Type `@` and part of a thread title to reference a thread on the same server (or on a linked machine when Linked environments is enabled). You can also drag threads from the sidebar onto the composer, or paste a copied thread link. The prompt carries only a reference—the agent reads the thread on demand. Dropping a thread from an unlinked environment attaches a snapshot transcript file instead.
- **Projects (`@`)**: Type `@` and part of a project name to insert its folder path. Projects on the thread's machine appear with their full paths, even outside the current workspace. This references the project folder without changing the thread's workspace; the agent's file access permissions still apply.
- **Models (`@`)**: Type `@` and part of a model or provider name (e.g. `@opus` or `@opus:opencode`) to reference a model in your prompt (such as for delegation) without changing the thread's model.
- **Images vs. files**: Images keep a thumbnail shelf above the composer plus optional inline chips; files live only as inline chips (deleting the last chip removes the file).

## Attached files

Select any file chip in a draft or sent message to preview it (syntax-highlighted code/JSON, rendered/raw Markdown/HTML/CSV/TSV, audio playback, and ZIP folder browsing). Select **Load anyway** when a remote attachment exceeds the preview download limit.

When a preview asks for a file password, enter it and select **Unlock**. CCode uses the password on your device. Web and desktop can unlock supported PDF, ZIP, Office, and OpenDocument files. The mobile app can unlock ZIP attachments, and Android can unlock PDFs. Ebooks protected by DRM need a compatible reader.

## Images and videos in messages

Select an image or video attachment or link to preview it.

- **Web and desktop**: Right-click media to save it or copy its path/URL. To copy a still image, pause the video on the frame you want, right-click it, and choose **Copy video frame**. Some video hosts block frame copying.
- **Desktop**: Right-click media or any file link and choose **Copy file** to paste the file itself into Finder, Explorer, or another app. A file on a remote environment is downloaded first. On Linux with Wayland, return to CCode if you switched away during the download; the copy finishes then.
- **Mobile**: Long-press a thumbnail and choose **Save or share**. To copy a still image, pause the inline video and choose **Copy video frame** from the **…** menu below it, or use **File actions** in the file viewer. On iOS, exit the full-screen player first.

File links point to the file on the environment's machine, so moving or deleting the original breaks the preview—save a copy if you need to keep it.

## Files outside the workspace

Following an agent's file link to a file outside the workspace opens it read-only. External HTML files cannot load neighboring scripts, styles, or images.

## HTML and PDF files in the file viewer

On web and desktop, HTML and PDF files open rendered (HTML previews are sandboxed from your CCode session; line-specific HTML links open source view). On mobile, PDFs open in the native iOS viewer or an installed Android viewer.
