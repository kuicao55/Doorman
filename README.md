# Doorman

Run a script on a schedule. Start an agent only when the script says go — or skip the script and
start the agent directly, like a Paseo schedule.

Most scheduled jobs wake an AI agent every interval even when there is nothing to do. Doorman
splits the cheap question from the expensive work: a script answers "is there work?" with a small
JSON object, and only a `launch: true` answer starts an agent. A quiet run costs one short-lived
process. Jobs in **agent** mode ignore the script entirely and send a fixed prompt, so Doorman can
also replace Paseo's built-in schedules.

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

This repository is the plugin source. Install it in Paseo with **Settings → Plugins → Install
from source** and the source `github:kuicao55/Doorman`, or from the CLI:

```sh
paseo plugin install github:kuicao55/Doorman
paseo plugin ls doorman
paseo plugin update doorman          # pull a newer commit
```

For development, install the working directory instead and reload it after edits:

```sh
paseo plugin install /path/to/Doorman
npm run typecheck && npm test
paseo plugin reload doorman
```

### Updating

The header's **Check update** runs `paseo plugin update doorman --check --json` on the daemon host
and compares the installed revision with the source's latest commit. **Update now** starts
`paseo plugin update doorman --yes`; the daemon stops this plugin and loads the new revision, so
the screen reconnects. The same commands work from a terminal:

```sh
paseo plugin update doorman --check
paseo plugin update doorman
```

Open the Doorman screen from the sidebar, or Command Center → "Doorman".

### Which host runs the job?

A plugin is installed into **one Paseo daemon**, and its jobs run on that daemon. The screen
header shows the host. Installing Doorman on the Mac mini is a separate install: add it there,
then create jobs there with the mini's projects and profiles. If Doorman appears after opening
Paseo on another machine, that app is connected to the host where it is installed. Jobs never
execute on the client device that happens to be viewing the screen.

## The screen

- **Job list** — name, schedule, next run, last result, and a one-line reason. A red count in
  the sidebar means a job is failing; opening the screen clears it.
- **Job detail** — status, recent 20 runs (one thin bar per run), run output, script, project,
  agent, and timeout. **Run now** runs the gate immediately.
- **New job** — name, what each run does, project, script (with a file browser on the daemon host),
  schedule, and agent. The script editor has two modes: **Script file** keeps the chosen path in
  Script and only extra flags in Arguments; a `.py`, `.sh`, `.js`, or `.rb` file picks its
  interpreter automatically (override it in the optional Interpreter field). **Command** runs an
  arbitrary executable with its arguments. Advanced holds the environment, timeout, time zone,
  and custom provider/model.
- **Agent picker** — search saved Paseo profiles or any enabled provider's models, grouped by
  provider (Claude, Codex, Pi, Cursor, …). Picking a model stores `provider` + `model`; picking a
  profile copies its full configuration. Choosing the same model again is not required: type a
  `provider/model` under Advanced for anything the picker does not list. The target can be a new
  agent per run, a **managed agent** reused for a day/week/month until it ages out or fills its
  context window, or one existing agent. A job can also be bound to one Paseo **workspace**:
  every new or managed agent it creates lives inside that workspace, and a managed rotation
  replaces the agent session in the same workspace. Jobs saved before this option keep
  **Auto** (Paseo creates a workspace per new agent) until you edit them and pick one.
- **Check update** — in the header. It asks the Paseo CLI for the latest Git revision; when there
  is a newer one, **Update now** installs it and Paseo reloads the plugin.

## Run modes

Each job does one of two things on every due occurrence:

- **Run a script (gate)** — the default. The script decides whether an agent starts.
- **Start an agent** — the job holds a prompt and sends it straight to the agent, with no process
  in between. This is the same shape as a Paseo schedule: host, project, agent, prompt.

Both modes share schedules, daily windows, targets, and history.

## Script contract (script mode)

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

Only `launch` is required. The prompt can come from the script, from the job's optional
**Prompt** field, or from both: Doorman joins the job prompt first, a blank line, then the script
prompt, and caps the result at 8 KB. `reason` is optional; `title` and `target` override the job
defaults for this run.

| Script outcome                                           | Run status         | Agent started?                    |
| -------------------------------------------------------- | ------------------ | --------------------------------- |
| exit code != 0                                           | `failed`           | no                                |
| exit 0, stdout is not JSON or has no `launch`            | `invalid_contract` | no                                |
| `launch: false`                                          | `quiet`            | no                                |
| `launch: true` with no prompt here or in the job         | `invalid_contract` | no                                |
| `launch: true`                                           | `launched`         | yes, or queued to an existing agent |
| `launch: true`, agent creation/send fails                | `launch_failed`    | no                                |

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
- **Daily window** — an optional local time range (`"window": {"startMinute": 360,
  "endMinute": 1380}` for 06:00–23:00). Both ends are inclusive; a start later than the end
  crosses midnight. Interval jobs restart their cadence at the window opening each day, and cron
  matches outside the window are skipped. The window uses the same IANA time zone as the cron
  expression. Leave it `null` to run all day.

### Placeholders and moving jobs

`cwd` and every environment value expand `${VAR}` from the daemon process at run time. That is
how one exported job document can follow a repository path that differs per machine.
**Export** shows the jobs as JSON. **Import** accepts either `{"jobs": [...]}` or a bare array.

### Job workspace

A job has optional `workspaceId` and `workspaceName` fields. When `workspaceId` is set, `new`
and `managed` targets create their agents with `paseo.workspaces.ref(id).agents.create(...)`
instead of `paseo.agents.create(...)`, so every run and every rotated managed session stays in
that one workspace. Managed rotation checks the agent's workspace rather than its working
directory while bound. Archive/delete the workspace later and the next launch fails with
`launch_failed` until you pick another workspace or set it back to Auto. When `workspaceId` is
`null` (the default, and what existing jobs keep), behaviour is unchanged: Paseo creates a
workspace for each new agent. `agent` targets are unaffected.

### Agent targets

- `{ "kind": "new", "profileId": "<id>" }` — create an agent from a saved Paseo profile. Doorman
  copies the profile's provider, model, mode, thinking option, options, and system prompt, then
  sets the prompt (from the script, or from `agentPrompt` in agent mode). The profile must exist
  on the daemon host. `profileName` is kept for display, and `cwd` defaults to the job's working
  directory.
- `{ "kind": "new", "provider": "pi" }` — create an agent without a profile. `provider` may be
  `provider/model`; with a bare provider, Doorman asks the daemon for that provider's model list
  and uses the first entry, unless the job sets `model`.
  The agent is created with label `doorman/job=<job id>` and metadata `{ jobId, runId }`.
- `{ "kind": "managed", "provider": "pi", "maxAgeMs": 604800000,
  "rotateAtContextPercent": 90 }` — **managed agent**. On each launch Doorman looks up the newest
  agent it created for this job (`doorman/managed=1` label) and reuses it while all of these hold:
  it is younger than `maxAgeMs` (`null` = no time limit), its last turn used less than
  `rotateAtContextPercent` of the context window (`null` = off), and its provider/model and
  working directory still match the job. Otherwise the old agent is archived and a fresh one is
  created. New managed agents are titled `<Agent title or job name> · <period>` where the period
  is a day (`2026-12-13`), ISO week (`2026-W50`), month (`2026-12`) or year, depending on the
  lifetime; `null` lifetimes use `persistent`. They also carry labels `doorman/job` and
  `doorman/period`. `archiveOnFinish` does not apply to managed agents: they must stay alive to be
  reused.
- `archiveOnFinish` (default `true`, `new` targets only) — Paseo schedules behave this way: each
  run gets its own agent, which is archived when its first turn ends (`turn_completed`,
  `turn_failed`, or `turn_canceled`). Repeated runs therefore do not leave a growing list of
  conversations. Set it to `false` to keep every run active.
- `archivePrevious` (legacy, default `false`) — archive the agent this job created last time when
  the next one launches. Useful when `archiveOnFinish` is off but you still want only the latest
  run kept.
- `{ "kind": "agent", "id": "<agent id>" }` — send the prompt to an existing agent. The message
  is queued behind its running turn (`activeTurnBehavior: "queue"`); it never interrupts. This is
  the other way to avoid new conversations: every run lands in the same agent.

## Limits

- stdout and stderr are capped at 1 MB each.
- A prompt longer than 8 KB is truncated; the run records `prompt_truncated`.
- Default timeout is 300,000 ms (job-configurable, 1 s – 1 h).
- The UI keeps the 20 most recent runs; history keeps 200.
- Notification rules: a `launch_failed` run notifies immediately; a job that fails 3 times in a
  row notifies once.

## Notes and limits of v1

- This is a local, unsandboxed command runner. It is not published to the plugin registry; install
  it from its Git source or a checkout.
- Jobs and script paths belong to the daemon host. The script file browser lists that host's
  filesystem, and saved Paseo profiles are read from that host's daemon config.
- The plugin server receives a Paseo SDK connection in handler/hook contexts. Scheduled runs use
  the latest one. If the daemon runs with no Paseo client attached and no agent activity, a
  launch can report `No Paseo connection yet`; opening the app once fixes it. Quiet and failed
  runs never need a connection.
- Job settings are host-scoped: each daemon has its own copy. Use Export/Import to move them.
- Rotating a managed agent archives the old agent session. In Auto mode its workspace (created
  by Paseo for that agent) is not archived; when the job is bound to a workspace, rotation only
  changes the agent session inside that workspace. Archived conversations are hidden by default
  but remain searchable history.

## Development

```sh
npm install
npm run typecheck
npm test
```

Tests cover the cron subset (including both DST switches), the day OR/AND rule, and contract
parsing/limits.