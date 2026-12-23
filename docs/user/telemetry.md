# Product usage data and diagnostics

This fork has no default product analytics, relay trace, or mobile crash-report destination. Operators can configure their own receivers. Prompts, responses, file contents, and credentials are excluded from product usage events. An [agent feedback](#agent-feedback) report can include conversation text if you explicitly approve it.

## Product usage events

To enable usage events, set `T3CODE_TELEMETRY_HOST` and `T3CODE_TELEMETRY_KEY` in the server or desktop launcher environment. The configured receiver gets events under a hashed random install ID, with provider, catalog model name, reasoning effort, permission mode, turn outcome, duration, release channel, and token counts. Agent feedback stays local unless this receiver is configured and enabled.

## Disable telemetry

- **Settings**: Turn off **Settings → Maintenance → Privacy → Share usage and diagnostics** (web, desktop, and mobile, per environment). It stops usage events and relay traces at once, discards anything not yet sent, and stays off across restarts. The switch is locked off when one of the opt-outs below already applies.
- **Server / CLI**: Set `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` before starting (`DO_NOT_TRACK=1` takes precedence). A server started with `DO_NOT_TRACK=1` also saves the Settings switch as off, so removing the variable later does not turn sharing back on. CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`) disable telemetry by default unless `T3CODE_TELEMETRY_ENABLED=true`.
- **Desktop app**: Export `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` in your shell profile (macOS/Linux) or user environment variables (Windows) and restart.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.
- **Mobile app**: Toggle **Send crash reports** and **Send connection traces** separately in **Settings → About CCode → Diagnostics**.

## Relay connection diagnostics

Configure a fork-owned connection-trace receiver with `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL`, `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET`, and `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN` for CLI and desktop/web builds. Mobile builds use the corresponding `T3CODE_MOBILE_OTLP_TRACES_*` variables. Connection traces contain timings, request paths, environment/thread IDs, and error types. Server telemetry opt-outs and `T3CODE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED` also stop the server's relay trace exporter.

Mobile crash reporting requires `T3CODE_MOBILE_OBSERVE_URL` at build time. Configure `T3CODE_MOBILE_EAS_PROJECT_ID` for the ID the receiver accepts. Mobile builds only check for OTA updates when a fork-owned EAS project ID is configured.

## Agent feedback

Optional tool for agents to report CCode bugs or missing capabilities. Configure in **Settings → Maintenance → Agent feedback**:

- **Off** (default): Feedback tools and `t3 feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic** also lets agents report CCode problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

Approval cards show the report's payload (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB); the provider, model, and app version are added when it is sent. File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, turn status, and the one-line results of scheduled runs to the CCloud relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
