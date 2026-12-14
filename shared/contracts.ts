import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Where a launch goes.
 *
 * `new` creates an agent. `agent` sends a message to an agent that already exists. `managed`
 * keeps one agent per period: it reuses the newest matching agent while it is young enough and
 * below the context threshold, and archives it before creating the next one.
 */
export const JobTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("new"),
    /** A saved Paseo profile on this host. It supplies provider, model, mode and options. */
    profileId: z.string().optional(),
    /** The profile's display name, kept so the job reads well if the profile is renamed. */
    profileName: z.string().optional(),
    /**
     * Provider id, or `provider/model`, when no profile is selected. A bare provider resolves
     * to its first listed model.
     */
    provider: z.string().default(""),
    /** Model id to append to `provider`. Optional; a `provider/model` string wins. */
    model: z.string().optional(),
    /** Overrides the job's cwd for the created agent. Supports `${VAR}` placeholders. */
    cwd: z.string().optional(),
  }),
  z.object({
    kind: z.literal("managed"),
    /** Same fields as `new`; the agent is reused instead of created on every run. */
    profileId: z.string().optional(),
    profileName: z.string().optional(),
    provider: z.string().default(""),
    model: z.string().optional(),
    cwd: z.string().optional(),
    /**
     * Rotate to a fresh agent once the current one is this old. `null` keeps it until the
     * context threshold or a target change retires it.
     */
    maxAgeMs: z
      .number()
      .int()
      .min(1_000)
      .nullable()
      .default(7 * 24 * 60 * 60_000),
    /** Rotate when the last turn used at least this share of the context window. */
    rotateAtContextPercent: z.number().int().min(1).max(100).nullable().default(90),
  }),
  z.object({
    kind: z.literal("agent"),
    /** The id of an existing agent. The prompt is queued behind its running turn. */
    id: z.string().min(1),
  }),
]);
export type JobTarget = z.infer<typeof JobTargetSchema>;

/** Either standard 5-field cron or a fixed interval. */
export const JobScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), expression: z.string().min(1) }),
  z.object({ kind: z.literal("every"), everyMs: z.number().int().min(1_000) }),
]);
export type JobSchedule = z.infer<typeof JobScheduleSchema>;

/** A daily run window in the job's time zone. Minutes are local wall-clock minutes. */
export const DailyWindowSchema = z.object({
  /** Inclusive start, 0 = 00:00. */
  startMinute: z.number().int().min(0).max(1_439),
  /** Inclusive end, 1_439 = 23:59. Start > end means the window crosses midnight. */
  endMinute: z.number().int().min(0).max(1_439),
});
export type DailyWindow = z.infer<typeof DailyWindowSchema>;

/** What a scheduled run does: run the gate script, or send a fixed prompt straight to an agent. */
export const JobModeSchema = z.enum(["script", "agent"]);
export type JobMode = z.infer<typeof JobModeSchema>;

/**
 * One scheduled job. Kept in plugin settings (host scope), not in plugin-data: every client of
 * this daemon shares it, and removing the plugin installation removes it too.
 */
export const JobSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** `script` runs the gate; `agent` starts the agent directly with `agentPrompt`. */
  mode: JobModeSchema.default("script"),
  schedule: JobScheduleSchema,
  /** Local time-of-day window for `schedule`; null means every hour. */
  window: DailyWindowSchema.nullable().default(null),
  /** Executable for `script` mode. Not run through a shell. */
  command: z.string().default(""),
  args: z.array(z.string()).default([]),
  /** Prompt for `agent` mode. In `script` mode, an optional base prompt (see `composePrompt`). */
  agentPrompt: z.string().default(""),
  /** Optional title for the agent `agent` mode starts. */
  agentTitle: z.string().default(""),
  /** Working directory. Empty means the daemon's working directory. Supports `${VAR}`. */
  cwd: z.string().default(""),
  /**
   * Paseo workspace this job's agents live in. When set, new and managed targets create their
   * agents inside it instead of letting Paseo make a new workspace per agent. `null` keeps the
   * old behaviour; existing jobs stay `null` until the user binds one.
   */
  workspaceId: z.string().nullable().default(null),
  /** The workspace's display name at the time it was chosen. */
  workspaceName: z.string().nullable().default(null),
  /** Extra environment variables for the script. Values support `${VAR}`. */
  env: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1_000).max(3_600_000).default(300_000),
  target: JobTargetSchema,
  /** IANA zone used to read the cron expression and the daily window. Empty = daemon zone. */
  timeZone: z.string().default(""),
  /**
   * Legacy cleanup: archive the previous agent this job created when the next one launches.
   * `archiveOnFinish` handles repeated runs without waiting for the next launch.
   */
  archivePrevious: z.boolean().default(false),
  /**
   * Archive a newly created agent once its first turn ends. Paseo's own schedules default to
   * this, so repeated runs do not pile up conversations. Ignored for `managed` targets, which
   * must stay alive to be reused.
   */
  archiveOnFinish: z.boolean().default(true),
});
export type Job = z.infer<typeof JobSchema>;

export const JobsSettings = defineSettings({
  id: "jobs",
  scope: "host",
  version: 1,
  schema: z.object({ jobs: z.array(JobSchema).default([]) }),
});
export type JobsDocument = z.infer<typeof JobsSettings.schema>;

/** How a run ended. `running` only appears while it is in flight, or after a crash. */
export const RunStatusSchema = z.enum([
  "running",
  "quiet",
  "launched",
  "failed",
  "invalid_contract",
  "launch_failed",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunRecordSchema = z.object({
  runId: z.string(),
  jobId: z.string(),
  jobName: z.string(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  status: RunStatusSchema,
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  /** The script's `reason`, or an error summary. */
  reason: z.string().nullable(),
  /** `title` from the contract, when it launched. */
  title: z.string().nullable(),
  /** What was (or would have been) sent to the agent. Never synthesized from stdout. */
  prompt: z.string().nullable(),
  promptTruncated: z.boolean(),
  agentId: z.string().nullable(),
  target: JobTargetSchema,
  /**
   * Raw output tails for the UI. The full stdout beyond these tails is not kept: only the
   * contract JSON, which the script itself chose to emit, drives what is sent to an agent.
   */
  stdoutTail: z.string(),
  stderrTail: z.string(),
  error: z.string().nullable(),
  trigger: z.enum(["schedule", "manual"]),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const JobRuntimeSchema = z.object({
  jobId: z.string(),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().nullable(),
  lastStatus: RunStatusSchema.nullable(),
  consecutiveFailures: z.number(),
  running: z.boolean(),
  lastAgentId: z.string().nullable(),
  /** The last finished run's human reason, for the job card. */
  lastReason: z.string().nullable(),
  /** Wall-clock duration of the last finished run. */
  lastDurationMs: z.number().nullable(),
  /** Oldest to newest, at most the last 20 runs. Feeds the status strip. */
  recentStatuses: z.array(RunStatusSchema),
});
export type JobRuntime = z.infer<typeof JobRuntimeSchema>;

export const StateRpc = defineRpc({
  name: "doorman.state",
  input: z.object({
    /** When set, `recentRuns` holds this job's runs only. */
    jobId: z.string().optional(),
    /** Most recent runs to return, newest last. */
    limit: z.number().int().min(1).max(50).optional(),
  }),
  output: z.object({
    now: z.number(),
    jobs: z.array(JobRuntimeSchema),
    recentRuns: z.array(RunRecordSchema),
    badge: z.object({
      count: z.number(),
      jobIds: z.array(z.string()),
    }),
  }),
});

export const RunNowRpc = defineRpc({
  name: "doorman.run",
  input: z.object({ jobId: z.string() }),
  output: z.object({
    started: z.boolean(),
    runId: z.string().optional(),
    reason: z.string().optional(),
  }),
});

/** A saved agent profile from the daemon config. */
export const ProfileSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
});
export type ProfileSummary = z.infer<typeof ProfileSummarySchema>;

/** One model a provider offers, for the picker. */
export const ProviderModelSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  legacy: z.boolean(),
});
export type ProviderModelSummary = z.infer<typeof ProviderModelSummarySchema>;

/** An enabled provider with the models it can start. */
export const ProviderSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  models: z.array(ProviderModelSummarySchema),
});
export type ProviderSummary = z.infer<typeof ProviderSummarySchema>;

/** A Paseo project on this host, used as the job's working directory. */
export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/** A Paseo workspace on this host that a job can keep all of its agents in. */
export const WorkspaceSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  directory: z.string().nullable(),
  projectId: z.string(),
  projectName: z.string(),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

export const SetupRpc = defineRpc({
  name: "doorman.setup",
  input: z.object({}),
  output: z.object({
    profiles: z.array(ProfileSummarySchema),
    providers: z.array(ProviderSummarySchema),
    projects: z.array(ProjectSummarySchema),
    workspaces: z.array(WorkspaceSummarySchema),
    home: z.string(),
    /** Read failures (for example an unreachable host), shown in the editor. */
    errors: z.array(z.string()),
  }),
});
export type SetupResult = z.infer<typeof SetupRpc.output>;

export const BrowseEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["dir", "file", "other"]),
  executable: z.boolean(),
});
export type BrowseEntry = z.infer<typeof BrowseEntrySchema>;

export const BrowseRpc = defineRpc({
  name: "doorman.browse",
  input: z.object({
    path: z.string().optional(),
  }),
  output: z.object({
    path: z.string(),
    parent: z.string().nullable(),
    entries: z.array(BrowseEntrySchema),
    error: z.string().nullable(),
  }),
});
export type BrowseResult = z.infer<typeof BrowseRpc.output>;

export const ClearBadgeRpc = defineRpc({
  name: "doorman.clear-badge",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

/** Check the installed plugin's Git source for a newer commit. */
export const UpdateCheckRpc = defineRpc({
  name: "doorman.update-check",
  input: z.object({}),
  output: z.object({
    currentRevision: z.string().nullable(),
    latestRevision: z.string().nullable(),
    updateAvailable: z.boolean(),
    /** Human-readable failure, for example when the Paseo CLI cannot be found. */
    error: z.string().nullable(),
  }),
});
export type UpdateCheckResult = z.infer<typeof UpdateCheckRpc.output>;

/** Ask the host to install the available update. The plugin restarts afterwards. */
export const UpdateApplyRpc = defineRpc({
  name: "doorman.update-apply",
  input: z.object({}),
  output: z.object({
    started: z.boolean(),
    error: z.string().nullable(),
  }),
});
export type UpdateApplyResult = z.infer<typeof UpdateApplyRpc.output>;

/** A stable id for a job created from the UI. */
export function newJobId(): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `job_${Date.now().toString(36)}_${random}`;
}