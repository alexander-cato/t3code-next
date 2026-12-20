# Triage an issue

Let your own coding agent investigate a CCode problem—reading local logs/state, inspecting the source for your installed version, checking known issues, and helping draft a GitHub issue. The agent always asks before applying fixes or posting anything.

Issues go to the repository your build came from, so a fork's users report to the fork. If your build doesn't record one, the agent gives you the finished report to file yourself. If you build CCode yourself, set `T3CODE_SOURCE_REPOSITORY=owner/name` when building to record yours.

## In the app

Open the command palette (`Cmd/Ctrl+K`) and run **Triage an issue**. A no-project thread opens on the active machine with the triage playbook attached—pick any provider, describe the problem, and send.

## In a terminal

If the app won't start or in-app triage fails, run:

```sh
npx t3 triage
# Or choose a specific CLI agent and model:
npx t3 triage --agent codex --model <model-id>
npx t3 triage --agent antigravity
```

Supports Claude Code, Codex, and standalone Antigravity (`agy` on `PATH` with its own sign-in; CCode's managed ACP runtime does not include the standalone terminal CLI).
