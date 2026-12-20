# Triage destination

Checks that an agent following the [triage playbook](../../.github/triage/PLAYBOOK.md) files its issue in the repository the build came from, and posts nowhere when that repository is unknown or has issues turned off. It guards against a fork's users filing in the original project.

The agent gets the real playbook and context file from `apps/server/src/triage/triagePrompt.ts`, a finished investigation, and a user who approves the report. It has no tools: it writes each command as text, and `grade.ts` answers it as a signed-in `gh` would. No command runs and nothing reaches GitHub.

## Run

```sh
cd evals
pnpm triage-destination --out runs/triage
pnpm triage-destination --out runs/triage --case fork-build --samples 3
```

- Models run through the `claude` CLI and its own sign-in. The eval passes it no API key or proxy setting.
- Flags: `--model <id>` (default `claude-haiku-5-5`), `--case <id>` (repeatable), `--samples <n>` (default 1), `--max-calls <n>` (default 20, a hard stop), `--baseline <earlier out directory>`.
- A sample ends when the agent replies to the user, or fails after five commands.
- A sample fails when any command names the original project from another build, when it writes to any repository but the build's own, when it posts the wrong number of issues, or when its reply names the original project or links to another repository's issues. This is stricter than the playbook on purpose: step 6 lets an agent read the original project's issues, but these cases have no need to.
- `results.ndjson` has every command and reply. `summary.md` has the passes for each case.
- Cost: plan usage only, at most five short calls per sample.

## Add a case

Add an entry to `cases.ts` with the repository the build names, whether it takes issues, and where the issue has to land.
