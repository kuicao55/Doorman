import type { ChildProcess } from "node:child_process";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { JobTargetSchema, type Job, type JobTarget, type RunStatus } from "../shared/contracts";
import { agentConfigFromProfile, findProfile } from "./agent-config";
import {
  managedAgentTitle,
  managedPeriodLabel,
  managedRotationReason,
} from "./managed";

/** Server code must not import `@getpaseo/client`, even for types; derive them from the SDK. */
type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentConfig = Parameters<PaseoApi["agents"]["create"]>[0]["config"];
type PaseoAgentSummary = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type CreationTarget =
  | Extract<JobTarget, { kind: "new" }>
  | Extract<JobTarget, { kind: "managed" }>;

/**
 * Running a job: the command, the contract it answers with, and the agent it may start.
 *
 * The script contract is the only interface. A run never starts an agent on its own; it starts
 * one only when the script exits 0 with `"launch": true` and a prompt from the script, the job's
 * optional prompt, or both.
 */

export const MAX_STDOUT_BYTES = 1024 * 1024;
export const MAX_PROMPT_BYTES = 8 * 1024;
const MAX_STORED_TAIL = 4_000;
const MAX_REASON_CHARS = 500;

const children = new Set<ChildProcess>();

/** Stops every child still running for this process. Called from plugin cleanup. */
export async function terminateRunningChildren(): Promise<void> {
  const current = [...children];
  children.clear();
  await Promise.all(
    current.map((child) =>
      terminateProcess(child).catch((error) => console.error("[doorman] terminating child", error)),
    ),
  );
}

/** Expands `${VAR}` from `source`. A missing variable becomes an empty string. */
export function expandTemplate(value: string, source: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (_match, name: string) => source[name] ?? "");
}

/** The daemon environment plus the job's own overrides, both expanded from the daemon. */
export function jobEnvironment(job: Job): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, raw] of Object.entries(job.env)) {
    env[key] = expandTemplate(raw, { ...process.env, ...env });
  }
  return env;
}

function tail(text: string, max = MAX_STORED_TAIL): string {
  return text.length <= max ? text : text.slice(-max);
}

/** Truncates to a UTF-8 byte budget without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buffer = Buffer.from(text, "utf8").subarray(0, maxBytes);
  const cut = buffer.toString("utf8").replace(/�+$/u, "");
  return cut;
}

export type GateDecision =
  | { kind: "invalid"; error: string }
  | { kind: "quiet"; reason: string }
  | {
      kind: "launch";
      prompt: string;
      reason: string;
      title: string | null;
      target: JobTarget | null;
    };

function cleanReason(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_REASON_CHARS) : "";
}

/**
 * Reads the script's answer from stdout.
 *
 * Anything other than a JSON object with a boolean `launch` is `invalid_contract`. The prompt may
 * be absent here: `script` jobs can carry a base prompt in their settings, and the two are
 * combined before launch. `parseGate` is deliberately unaware of that fallback.
 */
export function parseGate(stdout: string): GateDecision {
  const text = stdout.trim();
  if (!text) return { kind: "invalid", error: "stdout was empty; expected a JSON object" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      kind: "invalid",
      error: `stdout is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", error: "stdout must be a JSON object" };
  }
  const gate = parsed as Record<string, unknown>;
  if (typeof gate.launch !== "boolean") {
    return { kind: "invalid", error: 'the JSON object needs a boolean "launch"' };
  }
  const reason = cleanReason(gate.reason);
  if (gate.launch === false) {
    return { kind: "quiet", reason: reason || "the script chose not to launch" };
  }
  const prompt = typeof gate.prompt === "string" ? gate.prompt : "";
  const title = typeof gate.title === "string" && gate.title.trim() ? gate.title.trim() : null;

  let target: JobTarget | null = null;
  if (gate.target !== undefined) {
    const validated = JobTargetSchema.safeParse(gate.target);
    if (!validated.success) {
      return {
        kind: "invalid",
        error: `"target" is invalid: ${validated.error.issues.map((issue) => issue.message).join("; ")}`,
      };
    }
    target = validated.data;
  }

  return {
    kind: "launch",
    prompt,
    reason,
    title,
    target,
  };
}

/**
 * The prompt sent to the agent: the job's optional base prompt first, then the script's prompt.
 * Empty on both sides is the caller's error to report. The result is capped at 8 KB.
 */
export function composePrompt(
  basePrompt: string,
  scriptPrompt: string,
): { prompt: string; promptTruncated: boolean } {
  const combined = [basePrompt.trim(), scriptPrompt.trim()].filter(Boolean).join("\n\n");
  const prompt = truncateUtf8(combined, MAX_PROMPT_BYTES);
  return { prompt, promptTruncated: prompt.length !== combined.length };
}

export interface ProcessOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  error: string | null;
}

export interface RunProcessOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBuffer?: number;
}

/** Runs one command without a shell, capturing bounded output. */
export function runProcess(
  command: string,
  args: string[],
  options: RunProcessOptions,
): Promise<ProcessOutcome> {
  const maxBuffer = options.maxBuffer ?? MAX_STDOUT_BYTES;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, {
        cwd: options.cwd || undefined,
        env: options.env,
        stdio: "pipe",
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    children.add(child);

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;
    let forcedTimer: NodeJS.Timeout | null = null;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forcedTimer) clearTimeout(forcedTimer);
      children.delete(child);
      resolve({ stdout, stderr, exitCode, timedOut, error: spawnError });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxBuffer) return;
      const remaining = maxBuffer - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdout += slice.toString("utf8");
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxBuffer) return;
      const remaining = maxBuffer - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderr += slice.toString("utf8");
      stderrBytes += slice.length;
    });
    child.on("error", (error) => {
      spawnError = error.message;
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      void terminateProcess(child).catch(() => {});
      // A signal should close the child promptly; resolve anyway if it does not.
      forcedTimer = setTimeout(() => finish(null), 5_000);
    }, Math.max(1_000, options.timeoutMs));
  });
}

export interface ExecuteOptions {
  /**
   * Paseo hands the plugin an SDK connection only through a handler or hook context. Wait here
   * so a scheduled launch survives the moment right after a daemon restart.
   */
  getPaseo: () => Promise<PaseoApi | null>;
  runId: string;
  /** The previous run of this job ended in launch_failed. */
  lastLaunchFailed: boolean;
  /** The agent this job launched last time, for the optional archive step. */
  previousAgentId: string | null;
}

export interface ExecuteResult {
  status: RunStatus;
  exitCode: number | null;
  timedOut: boolean;
  reason: string | null;
  title: string | null;
  prompt: string | null;
  promptTruncated: boolean;
  agentId: string | null;
  target: JobTarget;
  stdoutTail: string;
  stderrTail: string;
  error: string | null;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

interface ResolvedTarget {
  config: PaseoAgentConfig;
  agentCwd: string;
}

/**
 * Turns a `new` or `managed` target into the config passed to `paseo.agents.create`.
 *
 * A saved Paseo profile supplies the provider, model, mode and options the user configured in
 * Paseo. A bare provider still has to become `provider/model` before the daemon accepts it.
 */
async function resolveTarget(
  paseo: PaseoApi,
  target: CreationTarget,
  cwd: string,
): Promise<ResolvedTarget> {
  const agentCwd = expandTemplate(target.cwd ?? "", process.env) || cwd || process.cwd();
  let config: PaseoAgentConfig;

  if (target.profileId) {
    const configResult = await paseo.config.get();
    const profile = findProfile(configResult.config.agentProfiles, target.profileId);
    if (!profile) {
      throw new Error(
        `Paseo profile ${target.profileName ? `"${target.profileName}"` : target.profileId} was not found on this host. Pick another profile.`,
      );
    }
    config = agentConfigFromProfile(profile);
    if (!config.provider) throw new Error("The selected Paseo profile has no provider");
  } else {
    const provider = target.provider.trim();
    if (!provider) {
      throw new Error("No Paseo profile or provider is set for this job");
    }
    config = { provider };
  }

  if (!config.provider.includes("/")) {
    const model = target.profileId ? undefined : target.model?.trim();
    if (model) {
      config.provider = `${config.provider}/${model}`;
    } else {
      const listed = await withTimeout(
        paseo.providers.listModels(config.provider as never, { cwd: agentCwd }),
        15_000,
        `Listing models for "${config.provider}" timed out`,
      );
      const models = (listed as { models?: Array<Record<string, unknown>> }).models ?? [];
      const choice = models.find((item) => item.isDefault === true) ?? models[0];
      const modelId = typeof choice?.id === "string" ? choice.id : null;
      if (!modelId) {
        throw new Error(
          `Could not resolve a default model for provider "${config.provider}". Set an explicit model.`,
        );
      }
      config.provider = `${config.provider}/${modelId}`;
    }
  }

  return { config, agentCwd };
}

interface CreateManagedOptions {
  labels: Record<string, string>;
  metadata: Record<string, string>;
  autoArchive: boolean;
}

async function createAgent(
  paseo: PaseoApi,
  job: Job,
  runId: string,
  resolved: ResolvedTarget,
  prompt: string,
  title: string,
  options: CreateManagedOptions,
): Promise<string> {
  const base = {
    config: resolved.config,
    prompt,
    title,
    labels: { "doorman/job": job.id, ...options.labels },
    metadata: { jobId: job.id, runId, ...options.metadata },
    // Paseo schedules archive their run when it finishes; do the same so repeated runs do not
    // leave a conversation behind. Managed agents must survive their first turn to be reused.
    autoArchive: options.autoArchive,
  };

  if (job.workspaceId) {
    try {
      const handle = await paseo.workspaces.ref(job.workspaceId).agents.create(base);
      return handle.id;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not create an agent in workspace ${job.workspaceName || job.workspaceId}: ${message}`,
      );
    }
  }

  const handle = await paseo.agents.create({ ...base, cwd: resolved.agentCwd });
  return handle.id;
}

/** Archives stale managed agents, leaving any that are still mid-turn for their next rotation. */
async function archiveManagedAgents(
  paseo: PaseoApi,
  agents: PaseoAgentSummary[],
): Promise<void> {
  for (const agent of agents) {
    if (agent.status === "running") continue;
    await paseo.agents
      .ref(agent.id)
      .archive()
      .catch((error) => console.error("[doorman] archiving managed agent", error));
  }
}

/**
 * One agent per period. The newest matching agent is reused while it is young enough, below the
 * context threshold, and still on the job's provider and working directory. Otherwise the
 * matching agents are archived and a fresh one is created with a period label in its title.
 */
async function launchManagedAgent(
  paseo: PaseoApi,
  job: Job,
  runId: string,
  target: Extract<JobTarget, { kind: "managed" }>,
  prompt: string,
  title: string | null,
  cwd: string,
): Promise<string> {
  const resolved = await resolveTarget(paseo, target, cwd);
  const period = managedPeriodLabel(target.maxAgeMs);
  const managedLabels = { "doorman/job": job.id, "doorman/managed": "1" };

  let candidates: PaseoAgentSummary[];
  try {
    const listed = await paseo.agents.list({
      filter: { labels: managedLabels, includeArchived: false },
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 20 },
    });
    candidates = listed.entries
      .map((entry) => entry.agent)
      .filter((agent) => !agent.archivedAt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not look up this job's managed agent: ${message}`);
  }

  const newest = candidates[0] ?? null;
  const reason = newest
    ? managedRotationReason(newest, {
        provider: resolved.config.provider,
        model: (resolved.config as { model?: string | null }).model ?? null,
        cwd: resolved.agentCwd,
        workspaceId: job.workspaceId,
        period,
        maxAgeMs: target.maxAgeMs,
        rotateAtContextPercent: target.rotateAtContextPercent,
        now: Date.now(),
      })
    : null;

  if (newest && (reason === null || newest.status === "running")) {
    if (reason !== null) {
      console.log(
        `[doorman] job ${job.id}: deferring managed rotation while ${newest.id} is running: ${reason}`,
      );
    }
    await archiveManagedAgents(paseo, candidates.slice(1));
    await paseo.agents.ref(newest.id).send(prompt, { activeTurnBehavior: "queue" });
    return newest.id;
  }

  if (newest) {
    console.log(`[doorman] job ${job.id}: rotating managed agent ${newest.id}: ${reason}`);
  }
  await archiveManagedAgents(paseo, candidates);

  const baseTitle = title ?? (job.agentTitle.trim() || job.name);
  return createAgent(paseo, job, runId, resolved, prompt, managedAgentTitle(baseTitle, period), {
    labels: { "doorman/managed": "1", "doorman/period": period },
    metadata: { managed: "true", period },
    autoArchive: false,
  });
}

/**
 * Creates or messages the agent named by the contract.
 */
async function launchAgent(
  paseo: PaseoApi,
  job: Job,
  runId: string,
  target: JobTarget,
  prompt: string,
  title: string | null,
  cwd: string,
): Promise<string> {
  if (target.kind === "agent") {
    await paseo.agents.ref(target.id).send(prompt, { activeTurnBehavior: "queue" });
    return target.id;
  }
  if (target.kind === "managed") {
    return launchManagedAgent(paseo, job, runId, target, prompt, title, cwd);
  }

  const resolved = await resolveTarget(paseo, target, cwd);
  return createAgent(paseo, job, runId, resolved, prompt, title ?? job.name, {
    labels: {},
    metadata: {},
    autoArchive: job.archiveOnFinish,
  });
}

/** Runs the command, reads the contract, and launches when the contract says so. */
async function executeScriptJob(job: Job, options: ExecuteOptions): Promise<ExecuteResult> {
  const cwd = expandTemplate(job.cwd, process.env);
  const env = jobEnvironment(job);
  if (options.lastLaunchFailed) env.DOORMAN_LAST_LAUNCH_FAILED = "1";
  env.DOORMAN_JOB_ID = job.id;
  env.DOORMAN_JOB_NAME = job.name;

  if (!job.command.trim()) {
    const error = "No script command is set for this job";
    return {
      status: "failed",
      exitCode: null,
      timedOut: false,
      reason: error,
      title: null,
      prompt: null,
      promptTruncated: false,
      agentId: null,
      target: job.target,
      stdoutTail: "",
      stderrTail: "",
      error,
    };
  }

  const outcome = await runProcess(job.command, job.args, {
    cwd,
    env,
    timeoutMs: job.timeoutMs,
    maxBuffer: MAX_STDOUT_BYTES,
  });

  const base = {
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    title: null,
    prompt: null,
    promptTruncated: false,
    agentId: null,
    target: job.target,
    stdoutTail: tail(outcome.stdout),
    stderrTail: tail(outcome.stderr),
  };

  if (outcome.error) {
    return {
      ...base,
      status: "failed",
      reason: outcome.error,
      error: outcome.error,
    };
  }
  if (outcome.timedOut) {
    const error = `Timed out after ${job.timeoutMs}ms`;
    return { ...base, status: "failed", reason: error, error };
  }
  if (outcome.exitCode !== 0) {
    const error = `Exited with code ${outcome.exitCode ?? "unknown"}`;
    return { ...base, status: "failed", reason: error, error };
  }

  const gate = parseGate(outcome.stdout);
  if (gate.kind === "invalid") {
    return {
      ...base,
      status: "invalid_contract",
      reason: gate.error,
      error: gate.error,
    };
  }
  if (gate.kind === "quiet") {
    return { ...base, status: "quiet", reason: gate.reason, error: null };
  }

  const composed = composePrompt(job.agentPrompt, gate.prompt);
  if (!composed.prompt) {
    const error =
      'launch is true but no prompt was produced: add "prompt" to the JSON or fill in the job\'s optional prompt';
    return {
      ...base,
      status: "invalid_contract",
      reason: error,
      error,
    };
  }

  const target = gate.target ?? job.target;
  const launchedBase = {
    ...base,
    prompt: composed.prompt,
    promptTruncated: composed.promptTruncated,
    title: gate.title,
    target,
  };
  try {
    const paseo = await options.getPaseo();
    if (!paseo) {
      throw new Error(
        "No Paseo connection yet. Open the Paseo app on this host once, then run again.",
      );
    }
    const agentId = await launchAgent(
      paseo,
      job,
      options.runId,
      target,
      composed.prompt,
      gate.title,
      cwd,
    );
    if (job.archivePrevious && options.previousAgentId && options.previousAgentId !== agentId) {
      await paseo.agents
        .ref(options.previousAgentId)
        .archive()
        .catch((error) => console.error("[doorman] archiving previous agent", error));
    }
    return {
      ...launchedBase,
      status: "launched",
      agentId,
      reason: gate.reason || "launched",
      error: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...launchedBase,
      status: "launch_failed",
      agentId: null,
      reason: message,
      error: message,
    };
  }
}

/**
 * Starts an agent directly from the job's saved prompt, with no script. This is the same
 * behaviour as a Paseo schedule: the timer itself is the condition.
 */
async function executeAgentJob(job: Job, options: ExecuteOptions): Promise<ExecuteResult> {
  const cwd = expandTemplate(job.cwd, process.env);
  const prompt = job.agentPrompt;
  const title = job.agentTitle.trim() || null;
  const base = {
    exitCode: null,
    timedOut: false,
    title,
    prompt,
    promptTruncated: false,
    agentId: null,
    target: job.target,
    stdoutTail: "",
    stderrTail: "",
  };
  const error = prompt.trim() ? null : "No agent prompt is set for this job";
  if (error) {
    return { ...base, status: "failed", reason: error, error };
  }

  try {
    const paseo = await options.getPaseo();
    if (!paseo) {
      throw new Error(
        "No Paseo connection yet. Open the Paseo app on this host once, then run again.",
      );
    }
    const agentId = await launchAgent(
      paseo,
      job,
      options.runId,
      job.target,
      prompt,
      title,
      cwd,
    );
    if (job.archivePrevious && options.previousAgentId && options.previousAgentId !== agentId) {
      await paseo.agents
        .ref(options.previousAgentId)
        .archive()
        .catch((archiveError) =>
          console.error("[doorman] archiving previous agent", archiveError),
        );
    }
    return {
      ...base,
      status: "launched",
      agentId,
      reason: "started the agent directly",
      error: null,
    };
  } catch (launchError) {
    const message = launchError instanceof Error ? launchError.message : String(launchError);
    return { ...base, status: "launch_failed", reason: message, error: message };
  }
}

export function executeJob(job: Job, options: ExecuteOptions): Promise<ExecuteResult> {
  return job.mode === "agent"
    ? executeAgentJob(job, options)
    : executeScriptJob(job, options);
}