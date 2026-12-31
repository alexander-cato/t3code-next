# CCloud sandbox jobs

Agents submit jobs through this server, so each machine that runs one needs its own access to CCloud's sandbox service. CCloud owns the service, its worker and the API contract; `apps/server/src/sandbox/SandboxApiHttp.ts` is the only code here that knows the wire format.

## Connect a machine

1. Get the project's token and the service's CA certificate from whoever runs CCloud, and set up the SSH forward to the service. The API listens only on loopback.
2. Save the token in a file only the server's user can read.
3. Create `sandboxes.json` in the server's state directory (`<T3CODE_HOME>/userdata`):

```json
{
  "url": "https://127.0.0.1:8443/v1",
  "caFile": "/abs/path/sandbox-ca.pem",
  "projects": {
    "<CCode project id>": {
      "project": "<project name at CCloud>",
      "tokenFile": "/abs/path/sandbox-token",
      "automaticMinutesPerDay": 0
    }
  }
}
```

The file is read on every use, so changing it or rotating a token needs no restart. It is not a client setting: it names credential files and decides how much agents may use without asking.

`automaticMinutesPerDay` counts the run time agents asked for in any 24 hours. At `0`, the default, every job asks. The day's minutes are checked again when a job is saved, so jobs submitted together cannot pass it. A job over the template's own limits or with another image always asks.

## When a job looks stuck

- **CCloud not reachable** means the service did not answer, or something else answered on its address. The job keeps its last known state and is asked about again, up to a minute apart.
- A job is offered to CCloud for 24 hours. After that it ends as not started, but only if nothing left this machine or CCloud says it does not know the job. Otherwise CCode keeps asking.
- After 8 days without a result a job ends as unknown. CCloud keeps finished jobs for 7.
- The result of a job whose chat is archived waits until the chat is restored.
- **Files that only look like they hold a secret**, such as a test key, stop every job, also when they are already on the remote. Leave them out, or have a person add the SHA-256 of their contents to the project's `scan_allow` list at CCloud. A changed file needs a new entry.
- Records are in the `sandbox_jobs` table and returned files in `sandbox-files`, both removed 30 days after a job is over.
