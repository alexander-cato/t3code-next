# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                          |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask.              |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones. |
| **Full access**       | Runs commands and edits without approval prompts.                                         |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

## Remembering CCode tool approvals

When Codex asks to run a built-in CCode tool, such as starting a delegate, choose **Always allow in this project** to remember your approval for that tool and Codex instance. New threads in the same project use the saved approval.

Open **Settings → MCP servers → CCode tools** to revoke an approval. On mobile, open **Settings → Threads → CCode tools**. **Reset all** clears the approvals shown by your current filters.

## Allowing one blocked CCode action

When a chat below **Full access** tries a CCode action its mode doesn't cover, such as adding a project script or messaging a chat with **Full access**, CCode asks you instead of failing. The request appears in that chat, in its parent chat for a subagent, and wherever CCode lists chats that need you.

- Check the destination and its current access, then read what the agent wants to send or change. On a small screen or for a long request, choose **Review full message** or **Review full request** to see everything before allowing it. Closing the review leaves the request pending.
- Open **Request details** for exact identifiers and the CCode tool. You can copy the full message and other nonempty values. If a message requests a structured result, **Output schema** shows the full JSON you can copy.
- CCode marks hidden characters in place, such as **⟦Hidden character U+000D⟧** for a carriage return. Copying keeps the original characters. If an older server cannot show the exact text or structure, you can inspect what it sent and decline the request.
- **Allow once** runs that one call and the agent carries on. The chat's mode stays the same, and the next such call asks again.
- **Decline** changes nothing, and the agent is told you declined. A request nobody answers closes after 30 minutes.
- If you stop the turn, or what the call would change is different by the time you answer, nothing runs.

This works with Claude and Codex. Other providers, Plan mode, scheduled runs, linked environments and anything above a [managed policy](./managed-policy.md#permission-modes) limit are still refused, as are actions with lasting effects, such as adding an MCP server, scheduling work or starting a chat in a broader mode, watching a pull request from a broader chat, or saving a project script that runs by itself. Deleting a project together with its chats is refused too. A read-only connection can review the request. If you can answer requests but lack permission to make this change, you can only decline.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using CCode's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), CCode prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Muse Code, fx, and GitHub Copilot. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). If its review or a command rule blocks an action without asking, the thread shows what was blocked and why. When Claude stops there instead of finding another way, the thread is marked **Needs you** and does not settle automatically until you open it (a delegated thread still settles; its parent gets the reason). An action refused by your own hook or a file path rule shows only as a failed tool call. In **Full access**, Claude's own settings can still require approval, and dangerous removals are blocked, as are PowerShell commands Claude can't check because they contain `using module`, `using assembly`, `#requires`, or `Import-DscResource`, which can load code. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
  Codex offers only the modes your organization's `requirements.toml` or device management allows. If it rules out `danger-full-access`, **Full access** is unavailable and a thread already set to it runs in **Supervised**; if it also rules out `read-only`, pick a mode Codex offers. This covers sandbox requirements only, not approval-policy requirements, and when Codex can't report its requirements every mode stays offered.
- **Grok Build**: Restricted modes enable the SDK sandbox where supported. See the [Windows permission limits](./providers-grok.md#capabilities-and-limits).
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **GitHub Copilot**: In every mode, reads workspace files and runs commands it considers read-only without asking; see [GitHub Copilot](./providers-copilot.md#permission-modes).
- **ACP Registry agents**: CCode answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
