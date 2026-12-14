import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { browseDirectory } from "./server/browse";
import { executeJob, terminateRunningChildren, type ExecuteResult } from "./server/run";
import { StateStore } from "./server/state";
import { applyUpdate, checkForUpdate } from "./server/update";
import {
  inDailyWindow,
  minuteOfDay,
  nextCronTimeInWindow,
  nextEveryTimeInWindow,
} from "./server/cron";
import {
  BrowseRpc,
  ClearBadgeRpc,
  JobsSettings,
  RunNowRpc,
  SetupRpc,
  StateRpc,
  UpdateApplyRpc,
  UpdateCheckRpc,
  type Job,
  type ProviderSummary,
  type RunRecord,
  type WorkspaceSummary,
} from "./shared/contracts";

/**
 * Server code must not import `@getpaseo/client`, even for types: Paseo's plugin compiler
 * resolves type imports too, and a source install has no dev dependencies. Read the same type
 * off the plugin SDK instead.
 */
type PaseoApi = PluginHandlerContext["paseo"];

/**
 * Doorman's daemon half.
 *
 * A 30-second timer lives in this plugin process, beside Paseo's own schedules: it runs only
 * while the daemon runs. Each tick claims due jobs by advancing `nextRunAt` before the run
 * starts, so two ticks can never launch the same occurrence.
 *
 * Job definitions come from plugin settings (host scope). Cursors and run history stay in
 * `$PASEO_HOME/plugin-data/doorman/`.
 */

const TICK_MS = 30_000;
const FIRST_TICK_DELAY_MS = 4_000;
const RUNS_FOR_STATE = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export default function contribute(server: PluginServerContext) {
  let disposed = false;
  const store = new StateStore();
  const loaded = store.load().catch((error) => {
    console.error("[doorman] loading state", error);
  });
  const running = new Set<string>();

  /**
   * Paseo gives the plugin an SDK connection in handler and hook contexts only. Keep the latest
   * one for scheduled runs, which have no request of their own.
   */
  let capturedPaseo: PaseoApi | null = null;
  const capture = (paseo: PaseoApi) => {
    capturedPaseo = paseo;
  };
  const waitForPaseo = async (timeoutMs: number): Promise<PaseoApi | null> => {
    if (capturedPaseo) return capturedPaseo;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(250);
      if (capturedPaseo) return capturedPaseo;
    }
    return capturedPaseo;
  };

  server.addHook("agent.create.after", async (_payload, { paseo }) => {
    capture(paseo);
  });

  const serverSettings = server.registerSettings(JobsSettings);
  const readJobs = async (): Promise<Job[]> => {
    const current = await serverSettings.read();
    return current.status === "ready" ? current.values.jobs : [];
  };

  /** The next time a schedule fires strictly after `from`, inside its daily window. */
  const scheduleNext = (job: Job, from: number, previousDue: number | null): number | null => {
    try {
      const timeZone = job.timeZone || localTimeZone();
      if (job.schedule.kind === "every") {
        return nextEveryTimeInWindow(
          job.schedule.everyMs,
          previousDue ?? from,
          from,
          timeZone,
          job.window,
        );
      }
      return (
        nextCronTimeInWindow(
          job.schedule.expression,
          new Date(from),
          timeZone,
          job.window,
        )?.getTime() ?? null
      );
    } catch (error) {
      console.error(`[doorman] job ${job.id}: invalid schedule`, error);
      // Do not spin: a broken expression waits an hour before it is reported again.
      return from + 60 * 60_000;
    }
  };

  const notify = async (
    title: string,
    body: string,
    key: string,
    jobId: string,
  ): Promise<void> => {
    try {
      const result = await server.notifications.send({
        title,
        body,
        key,
        open: { type: "screen", screenId: "doorman", params: { jobId } },
        data: { jobId },
      });
      console.log(`[doorman] notification ${result.status}: ${title}`);
    } catch (error) {
      console.error("[doorman] sending notification", error);
    }
  };

  const recordResult = async (
    job: Job,
    runId: string,
    result: ExecuteResult,
    trigger: RunRecord["trigger"],
  ): Promise<void> => {
    const runtime = store.runtime(job.id);
    const finishedAt = Date.now();
    runtime.runningRunId = null;
    runtime.lastRunAt = finishedAt;
    runtime.lastStatus = result.status;
    runtime.lastLaunchFailed = result.status === "launch_failed";
    if (result.status === "launched" && result.agentId) runtime.lastAgentId = result.agentId;
    if (
      result.status === "failed" ||
      result.status === "invalid_contract" ||
      result.status === "launch_failed"
    ) {
      runtime.consecutiveFailures += 1;
    } else {
      runtime.consecutiveFailures = 0;
    }
    await store.finishRun(runId, {
      finishedAt,
      status: result.status,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      reason: result.reason,
      title: result.title,
      prompt: result.prompt,
      promptTruncated: result.promptTruncated,
      agentId: result.agentId,
      target: result.target,
      stdoutTail: result.stdoutTail,
      stderrTail: result.stderrTail,
      error: result.error,
      trigger,
    });
    await store.persist();

    if (result.status === "launch_failed") {
      await notify(
        `Doorman: ${job.name} could not start an agent`,
        result.error ?? "Launch failed",
        `doorman:launch-failed:${job.id}:${runId}`,
        job.id,
      );
    }
    if (runtime.consecutiveFailures === 3) {
      await notify(
        `Doorman: ${job.name} failed 3 times in a row`,
        result.error ?? result.reason ?? "The job keeps failing",
        `doorman:consecutive-failures:${job.id}:3`,
        job.id,
      );
    }
  };

  /**
   * Starts a run and returns immediately; completion updates state and history.
   * `nextRunAt` has already been advanced by the caller when the run is due.
   */
  const startRun = (
    job: Job,
    trigger: RunRecord["trigger"],
  ): { started: boolean; runId?: string; reason?: string } => {
    if (running.has(job.id)) return { started: false, reason: "This job is already running" };
    running.add(job.id);
    const runId = randomUUID();
    const runtime = store.runtime(job.id);
    runtime.runningRunId = runId;
    const record: RunRecord = {
      runId,
      jobId: job.id,
      jobName: job.name,
      startedAt: Date.now(),
      finishedAt: null,
      status: "running",
      exitCode: null,
      timedOut: false,
      reason: null,
      title: null,
      prompt: null,
      promptTruncated: false,
      agentId: null,
      target: job.target,
      stdoutTail: "",
      stderrTail: "",
      error: null,
      trigger,
    };

    void (async () => {
      try {
        await store.startRun(record);
        await store.persist();
        const result = await executeJob(job, {
          getPaseo: () => waitForPaseo(15_000),
          runId,
          lastLaunchFailed: runtime.lastLaunchFailed,
          previousAgentId: runtime.lastAgentId,
        });
        await recordResult(job, runId, result, trigger);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[doorman] job ${job.id} crashed`, error);
        await recordResult(
          job,
          runId,
          {
            status: "failed",
            exitCode: null,
            timedOut: false,
            reason: message,
            title: null,
            prompt: null,
            promptTruncated: false,
            agentId: null,
            target: job.target,
            stdoutTail: "",
            stderrTail: "",
            error: message,
          },
          trigger,
        );
      } finally {
        running.delete(job.id);
      }
    })();

    return { started: true, runId };
  };

  const tick = async (): Promise<void> => {
    if (disposed) return;
    await loaded;
    let jobs: Job[];
    try {
      jobs = await readJobs();
    } catch (error) {
      console.error("[doorman] reading settings", error);
      return;
    }

    const existing = new Set(jobs.map((job) => job.id));
    if (store.prune(existing)) await store.persist();

    const now = Date.now();
    for (const job of jobs) {
      if (!job.enabled) continue;
      const runtime = store.runtime(job.id);
      if (runtime.nextRunAt === null) {
        // First sight of this job: schedule forward, never backfill.
        runtime.nextRunAt = scheduleNext(job, now, null);
        await store.persist();
        continue;
      }
      if (runtime.nextRunAt > now) continue;
      // A window edited after the cursor was set may leave a due time outside it.
      if (job.window) {
        const timeZone = job.timeZone || localTimeZone();
        if (!inDailyWindow(minuteOfDay(new Date(now), timeZone), job.window)) {
          runtime.nextRunAt = scheduleNext(job, now, runtime.nextRunAt);
          await store.persist();
          console.log(`[doorman] job ${job.id}: skipped this occurrence (outside its window)`);
          continue;
        }
      }
      // Claim before running, even when the previous run is still in flight: a busy job skips
      // this occurrence instead of catching it up the moment the last run ends.
      runtime.nextRunAt = scheduleNext(job, now, runtime.nextRunAt);
      await store.persist();
      if (running.has(job.id)) {
        console.log(`[doorman] job ${job.id}: skipped this occurrence (previous run still going)`);
        continue;
      }
      const outcome = startRun(job, "schedule");
      if (!outcome.started) {
        console.log(`[doorman] job ${job.id}: skipped this tick (${outcome.reason})`);
      }
    }
  };

  server.handle(StateRpc, async (input, { paseo }) => {
    capture(paseo);
    await loaded;
    const jobs = await readJobs();
    const jobId = input.jobId;
    const limit = input.limit ?? RUNS_FOR_STATE;
    const runtimes = jobs.map((job) => {
      const runtime = store.runtime(job.id);
      const runs = store.recentRuns(20, job.id);
      const lastFinished = [...runs].reverse().find((record) => record.status !== "running");
      const lastDurationMs =
        lastFinished && lastFinished.finishedAt !== null
          ? lastFinished.finishedAt - lastFinished.startedAt
          : null;
      return {
        jobId: job.id,
        nextRunAt: runtime.nextRunAt,
        lastRunAt: runtime.lastRunAt,
        lastStatus: runtime.lastStatus,
        consecutiveFailures: runtime.consecutiveFailures,
        running: running.has(job.id),
        lastAgentId: runtime.lastAgentId,
        lastReason: lastFinished?.reason ?? null,
        lastDurationMs,
        recentStatuses: runs.map((record) => record.status),
      };
    });
    const failing = store.failingJobIds();
    return {
      now: Date.now(),
      jobs: runtimes,
      recentRuns: store.recentRuns(limit, jobId),
      badge: { count: failing.length, jobIds: failing },
    };
  });

  server.handle(RunNowRpc, async ({ jobId }, { paseo }) => {
    capture(paseo);
    await loaded;
    const jobs = await readJobs();
    const job = jobs.find((item) => item.id === jobId);
    if (!job) return { started: false, reason: "This job no longer exists" };
    if (running.has(job.id)) return { started: false, reason: "This job is already running" };
    const runtime = store.runtime(job.id);
    const now = Date.now();
    if (runtime.nextRunAt === null || runtime.nextRunAt <= now) {
      runtime.nextRunAt = scheduleNext(job, now, runtime.nextRunAt);
      await store.persist();
    }
    const outcome = startRun(job, "manual");
    return outcome.started
      ? { started: true, runId: outcome.runId }
      : { started: false, reason: outcome.reason };
  });

  server.handle(SetupRpc, async (_input, { paseo }) => {
    capture(paseo);
    const errors: string[] = [];
    let profiles: Awaited<ReturnType<typeof readProfiles>> = [];
    let providers: ProviderSummary[] = [];
    let projects: Awaited<ReturnType<typeof readProjects>> = [];
    let workspaces: WorkspaceSummary[] = [];

    async function readProfiles() {
      const result = await paseo.config.get();
      return (result.config.agentProfiles ?? []).map((profile) => ({
        id: profile.id,
        name: profile.name,
        provider: profile.provider,
        model: profile.model ?? null,
      }));
    }
    async function readProviders(): Promise<ProviderSummary[]> {
      const snapshot = await paseo.providers.snapshot();
      return snapshot.entries
        .filter((entry) => entry.enabled !== false)
        .map((entry) => ({
          id: entry.provider,
          label: entry.label ?? entry.provider,
          description: entry.description ?? null,
          models: (entry.models ?? [])
            .filter((model) => model.isSelectable !== false)
            .map((model) => ({
              id: model.id,
              label: model.label || model.id,
              description: model.description ?? null,
              isDefault: model.isDefault === true,
              legacy: model.legacy === true,
            })),
        }))
        .filter((entry) => entry.models.length > 0);
    }
    async function readProjects() {
      const result = await paseo.projects.list();
      return result.projects.map((project) => ({
        id: project.projectId,
        name: project.projectCustomName || project.projectDisplayName,
        path: project.projectRootPath,
      }));
    }

    async function readWorkspaces(): Promise<WorkspaceSummary[]> {
      const result = await paseo.workspaces.list({ page: { limit: 200 } });
      return result.entries
        .filter((workspace) => !workspace.internal && !workspace.background && !workspace.archivingAt)
        .map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          title: workspace.title ?? null,
          directory: workspace.workspaceDirectory ?? null,
          projectId: workspace.projectId,
          projectName: workspace.projectCustomName || workspace.projectDisplayName,
        }));
    }

    try {
      profiles = await readProfiles();
    } catch (error) {
      errors.push(
        `Could not read Paseo profiles: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      providers = await readProviders();
    } catch (error) {
      errors.push(
        `Could not read Paseo models: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      projects = await readProjects();
    } catch (error) {
      errors.push(
        `Could not read Paseo projects: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      workspaces = await readWorkspaces();
    } catch (error) {
      errors.push(
        `Could not read Paseo workspaces: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    profiles.sort((a, b) => a.name.localeCompare(b.name));
    projects.sort((a, b) => a.name.localeCompare(b.name));
    workspaces.sort(
      (a, b) =>
        a.projectName.localeCompare(b.projectName) || a.name.localeCompare(b.name),
    );
    return { profiles, providers, projects, workspaces, home: homedir(), errors };
  });

  server.handle(BrowseRpc, async ({ path }) => browseDirectory(path));

  server.handle(UpdateCheckRpc, async () => checkForUpdate());

  server.handle(UpdateApplyRpc, async () => applyUpdate());

  server.handle(ClearBadgeRpc, async () => {
    await loaded;
    store.clearBadge();
    await store.persist();
    return { ok: true };
  });

  const timer = setInterval(() => {
    void tick().catch((error) => console.error("[doorman] tick", error));
  }, TICK_MS);
  const firstTick = setTimeout(() => {
    void tick().catch((error) => console.error("[doorman] first tick", error));
  }, FIRST_TICK_DELAY_MS);

  return async () => {
    disposed = true;
    clearInterval(timer);
    clearTimeout(firstTick);
    await terminateRunningChildren();
  };
}