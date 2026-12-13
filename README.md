# Doorman

Run a script on a schedule. Start an agent only when the script says go.

Most scheduled jobs wake an AI agent every interval even when there is nothing to do. Doorman
splits the cheap question from the expensive work: a script answers "is there work?" with a small
JSON object, and only a `launch: true` answer starts an agent. A quiet run costs one short-lived
process.

## How it works

- A timer lives inside the plugin process in the daemon, next to Paseo's own schedules. It ticks
  every 30 seconds and runs only while the daemon runs.
- Each job's next due time is claimed and advanced before the run starts, so two ticks never
  launch the same occurrence.
- Job definitions live in plugin settings (host scope), shared by every client of that daemon.
  Runtime cursors and run history live in `$PASEO_HOME/plugin-data/doorman/`:
  - `state.json` — next/last run time, consecutive failures, last launched agent.
  - `runs.jsonl` — one line per run, up to the most recent 200 (1 MB rotation).
- On daemon start an expired cursor is caught up exactly once, and a run that was in flight when
  the daemon stopped is recorded as `failed` with "Daemon restarted before the run completed".

## Install

```sh
paseo plugin install /path/to/Doorman
paseo plugin ls doorman
paseo plugin logs doorman
```

After editing the source, run `npm run typecheck && npm test`, then
`paseo plugin reload doorman`.

Open the Doorman screen from the sidebar, or Command Center → "Doorman".

## Script contract

A job is one command plus arguments, run **without a shell**. The command's only interface to
Doorman is its exit code and a JSON object on stdout:

```json
{
  "launch": true,
  "prompt": "what to send to the agent",
  "title": "optional agent title",
  "reason": "one line for humans",
  "target": { "kind": "new", "provider": "pi", "cwd": "/abs/path" }
}
```

Only `launch`, `prompt`, and `reason` are needed. `title` and `target` override the job defaults
for this run.

| Script outcome                                   | Run status         | Agent started?                    |
| ------------------------------------------------ | ------------------ | --------------------------------- |
| exit code != 0                                   | `failed`           | no                                |
| exit 0, stdout is not JSON or has no `launch`    | `invalid_contract` | no                                |
| `launch: false`                                  | `quiet`            | no                                |
| `launch: true` with an empty/missing `prompt`    | `invalid_contract` | no                                |
| `launch: true`                                   | `launched`         | yes, or queued to an existing agent |
| `launch: true`, agent creation/send fails        | `launch_failed`    | no                                |

The default is always "do not start an agent". Raw stdout is never used as a prompt.

If `launch_failed` happens, the next run's command sees `DOORMAN_LAST_LAUNCH_FAILED=1`. Scripts
that delete or acknowledge their work item before asking for an agent must check that variable
and keep the item, or it is lost.

Doorman also exports `DOORMAN_JOB_ID` and `DOORMAN_JOB_NAME` to the script.

### Try the example

```sh
rm -f /tmp/doorman-demo-trigger
python3 examples/gate.py /tmp/doorman-demo-trigger     # quiet
echo "Summarize the latest release notes" > /tmp/doorman-demo-trigger
python3 examples/gate.py /tmp/doorman-demo-trigger     # launch
```

Create a job with command `python3`, argument `examples/gate.py /tmp/doorman-demo-trigger`, and
press **Run now**. Empty or missing trigger file → `quiet`. Non-empty → a new agent.
`DOORMAN_DEMO_FAIL=1` in the job environment shows the `failed` path.

### Schedules

- **Cron** — 5 fields: minute, hour, day of month, month, day of week.
  Each field accepts `*`, `a-b`, `*/n`, `a-b/n`, comma lists, and single numbers. Seconds,
  names (`jan`, `mon`), `n/step` without a base, `L`, `#`, and `W` are not supported.
  When both day fields are restricted they match as **either**; when either is `*` they match
  as **both**. The expression is read in the job's IANA time zone (default: the daemon's).
  `next` is found by scanning minute by minute, as Paseo's schedules do.
- **Fixed interval** — `every` a number of milliseconds. Missed intervals roll forward rather
  than piling up.

### Placeholders and moving jobs

`cwd` and every environment value expand `${VAR}` from the daemon process at run time. That is
how one exported job document can follow a repository path that differs per machine.
**Export** shows the jobs as JSON. **Import** accepts either `{"jobs": [...]}` or a bare array.

### Agent targets

- `{ "kind": "new", "provider": "pi" }` — create an agent. `provider` may be `provider/model`;
  with a bare provider, Doorman asks the daemon for that provider's model list and uses the
  first entry, unless the job sets `model`. `cwd` defaults to the job's working directory.
  The agent is created with label `doorman/job=<job id>` and metadata `{ jobId, runId }`.
  Optional **archive previous** archives the agent this job created last time.
- `{ "kind": "agent", "id": "<agent id>" }` — send the prompt to an existing agent. The message
  is queued behind its running turn (`activeTurnBehavior: "queue"`); it never interrupts.

## Limits

- stdout and stderr are capped at 1 MB each.
- A prompt longer than 8 KB is truncated; the run records `prompt_truncated`.
- Default timeout is 300,000 ms (job-configurable, 1 s – 1 h).
- The UI keeps the 20 most recent runs; history keeps 200.
- Notification rules: a `launch_failed` run notifies immediately; a job that fails 3 times in a
  row notifies once.

## Notes and limits of v1

- This is a local, unsandboxed command runner. It is not published or submitted to the plugin
  registry; install it from this folder.
- The plugin server receives a Paseo SDK connection in handler/hook contexts. Scheduled runs use
  the latest one. If the daemon runs with no Paseo client attached and no agent activity, a
  launch can report `No Paseo connection yet`; opening the app once fixes it. Quiet and failed
  runs never need a connection.
- Job settings are host-scoped: each daemon has its own copy. Use Export/Import to move them.

## Development

```sh
npm install
npm run typecheck
npm test
```

Tests cover the cron subset (including both DST switches), the day OR/AND rule, and contract
parsing/limits.