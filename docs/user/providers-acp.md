# ACP providers

CCode can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command. Enable built-in providers such as Codex, Claude, Grok Build, OpenCode, Pi, GitHub Copilot, and Antigravity directly in **Settings → Providers**.

Choose **Cursor** from the ACP Registry when you want to run the Cursor CLI. The built-in Cursor provider uses the Cursor SDK.

CCode negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## Add an agent

- **From the ACP Registry**: Open **Settings → Providers → Add provider**, search under **More agents** for an agent compatible with your server, click **Choose**, then **Add provider**. CCode then opens its settings, where you sign in. Registry agents are third-party code—review an agent's source and license before adding it. On mobile, choose **Add provider → ACP Registry**; the agent is downloaded onto each environment you chose when you add it.
- **Local ACP command**: Choose **Add provider → Set up manually → Run a local command**, then enter the command, its literal arguments (one per row—no shell expansion; e.g., `dsh` with `--profile` and `acp`), and a display name. On mobile, choose **Add provider → Enter manually** and set **Agent source** to **Local command**.

## Factory Droid and Oh My Pi

- **Factory Droid**: Search the registry for **Factory Droid** and click **Add** (it installs through npm, so `npm` must be on the CCode server's `PATH`). Sign in with **Login** (a pairing code you confirm in your browser), or choose **Factory API Key** and add `FACTORY_API_KEY` to the instance's **Environment**.
- **Oh My Pi**: Install `omp` on the machine running CCode, then click **Add** next to **Oh My Pi** in the same list. It fills in the local command `omp acp`; enter a full path instead if `omp` is not on that machine's `PATH`. Oh My Pi uses the provider logins and API keys already set up in `omp`.

## Installation and updates

Registry agents run on your CCode server (including when accessed remotely) and install under `<t3-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. CCode checks for Registry updates in the background and installs them on the next provider refresh. It keeps the previous downloaded version to go back to and removes older ones that no session, terminal, setting or running program uses. Where it cannot check for running programs, as on Windows or without `lsof`, or cannot read a secret `PATH` in the provider settings, it keeps them all. Set **Executable override** to use your own local binary instead.

Enabled registry agents prepare automatically when the environment starts, including after importing settings. If a download fails, choose **Prepare agent** in the provider's settings to retry without removing its saved configuration. If an installed agent stops working, **Repair installation** downloads and installs it again.

## Sign in

Open the agent's account section in **Settings → Providers** and click **Sign in** (choose an auth method if multiple are offered).

- **Browser sign-in**: Opens the auth URL on your device while the agent runs on the server.
- **Terminal sign-in**: Runs in an in-app terminal on the server (or uses a response field on mobile).
- **API keys**: Add required variables in the instance's **Environment variables**.

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent on the server while keeping history.

## Models, commands, and native sessions

- **Models & options**: Reported automatically by the agent in the model picker. Add unlisted model IDs under **Custom models**.
- **Commands & skills**: Agent slash commands appear under **Provider** in `/`; `$`-prefixed commands appear in the `$` skill menu.
- **Native sessions**: When supported by the agent, select it in **Settings → Providers**, choose a project, and select **List sessions** to import existing sessions into CCode threads. On mobile, open the agent in **Settings → Providers** and tap **Native sessions**.
- **Text generation**: Select an ACP model in **Settings → Threads → Text generation model** to generate titles, commit messages, and PR descriptions.

## Permissions and terminals

Registry agents enforce their own sandbox and approval rules (switchable via their mode picker in model options). When an agent asks for approval, CCode answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in chat.
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval. A Devin instance added from the Registry runs commands in CCode terminals that follow the thread's permission mode; new Devin setups use the [Devin provider](./providers-devin.md). Other agents run their own terminals and report output/exit status.

## Token usage

CCode records per-turn token usage from any ACP agent that returns standard `PromptResponse.usage` counters (leaving turns as unavailable when an agent omits `usage`). Older agents that report cumulative session totals instead of per-turn counters can inflate recorded turn totals until fixed upstream.

## Checkpoints

Checkpoint rollback restores workspace files as usual. Because ACP agents cannot rewind their own conversation, the next turn starts a fresh session with the kept conversation history.
