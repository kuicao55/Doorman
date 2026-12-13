import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RunRecord, RunStatus } from "../shared/contracts";

/**
 * Runtime state belongs to one daemon installation, not to the shared settings document:
 * cursors and run history are local, and job definitions live in settings.
 */

const MAX_RUNS = 200;
const MAX_RUNS_BYTES = 1024 * 1024;

export interface StoredJobRuntime {
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: RunStatus | null;
  consecutiveFailures: number;
  lastAgentId: string | null;
  lastLaunchFailed: boolean;
  runningRunId: string | null;
}

interface StoredState {
  version: 1;
  badgeClearedAt: number;
  jobs: Record<string, StoredJobRuntime>;
}

function emptyRuntime(): StoredJobRuntime {
  return {
    nextRunAt: null,
    lastRunAt: null,
    lastStatus: null,
    consecutiveFailures: 0,
    lastAgentId: null,
    lastLaunchFailed: false,
    runningRunId: null,
  };
}

export function pluginDataDir(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "doorman");
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

function isRunRecord(value: unknown): value is RunRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<RunRecord>;
  return (
    typeof record.runId === "string" &&
    typeof record.jobId === "string" &&
    typeof record.startedAt === "number" &&
    typeof record.status === "string"
  );
}

export class StateStore {
  private readonly statePath: string;
  private readonly runsPath: string;
  private state: StoredState = { version: 1, badgeClearedAt: 0, jobs: {} };
  private records: RunRecord[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(directory = pluginDataDir()) {
    this.statePath = join(directory, "state.json");
    this.runsPath = join(directory, "runs.jsonl");
  }

  /**
   * Reads disk state. A run that was still `running` when the daemon stopped is failed once,
   * here, so it neither stays in flight forever nor runs again on its own.
   */
  async load(): Promise<void> {
    const stateText = await readText(this.statePath);
    if (stateText) {
      try {
        const parsed = JSON.parse(stateText) as Partial<StoredState>;
        if (parsed && parsed.version === 1 && parsed.jobs && typeof parsed.jobs === "object") {
          this.state = {
            version: 1,
            badgeClearedAt:
              typeof parsed.badgeClearedAt === "number" ? parsed.badgeClearedAt : 0,
            jobs: parsed.jobs,
          };
        }
      } catch (error) {
        console.error("[doorman] ignoring unreadable state.json", error);
      }
    }

    const runsText = await readText(this.runsPath);
    if (runsText) {
      for (const line of runsText.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const value: unknown = JSON.parse(trimmed);
          if (isRunRecord(value)) this.records.push(value);
        } catch {
          console.error("[doorman] ignoring unreadable run line");
        }
      }
    }
    this.records.sort((a, b) => a.startedAt - b.startedAt);

    const now = Date.now();
    let reconciled = false;
    for (const record of this.records) {
      if (record.status !== "running") continue;
      record.status = "failed";
      record.finishedAt = now;
      record.timedOut = false;
      record.reason = "Daemon restarted before the run completed";
      record.error = "Daemon restarted before the run completed";
      const job = this.runtime(record.jobId);
      job.runningRunId = null;
      job.lastRunAt = record.finishedAt;
      job.lastStatus = "failed";
      job.consecutiveFailures += 1;
      reconciled = true;
    }
    if (reconciled) {
      await this.persist();
    }
  }

  /** The runtime for a job, created empty when the job is new. */
  runtime(jobId: string): StoredJobRuntime {
    const existing = this.state.jobs[jobId];
    if (existing) return existing;
    const created = emptyRuntime();
    this.state.jobs[jobId] = created;
    return created;
  }

  hasJob(jobId: string): boolean {
    return Boolean(this.state.jobs[jobId]);
  }

  allJobs(): Record<string, StoredJobRuntime> {
    return this.state.jobs;
  }

  badgeClearedAt(): number {
    return this.state.badgeClearedAt;
  }

  clearBadge(): void {
    this.state.badgeClearedAt = Date.now();
  }

  /** Removes state for jobs that no longer exist in settings. */
  prune(existingJobIds: ReadonlySet<string>): boolean {
    let changed = false;
    for (const jobId of Object.keys(this.state.jobs)) {
      if (!existingJobIds.has(jobId)) {
        delete this.state.jobs[jobId];
        changed = true;
      }
    }
    return changed;
  }

  /** Serializes writes so two ticks cannot interleave a claim with an older cursor. */
  persist(): Promise<void> {
    // Recover the chain after a failed write; otherwise every later save would reject too.
    this.writeChain = this.writeChain
      .catch((error) => console.error("[doorman] state write", error))
      .then(async () => {
        await atomicWrite(this.statePath, JSON.stringify(this.state));
      });
    return this.writeChain;
  }

  private persistRuns(): Promise<void> {
    this.writeChain = this.writeChain
      .catch((error) => console.error("[doorman] state write", error))
      .then(async () => {
        this.records.sort((a, b) => a.startedAt - b.startedAt);
        if (this.records.length > MAX_RUNS) {
          this.records = this.records.slice(-MAX_RUNS);
        }
        let text = this.records.map((record) => JSON.stringify(record)).join("\n");
        if (text.length > 0) text += "\n";
        if (Buffer.byteLength(text, "utf8") > MAX_RUNS_BYTES) {
          this.records = this.records.slice(-MAX_RUNS);
          text = this.records.map((record) => JSON.stringify(record)).join("\n");
          if (text.length > 0) text += "\n";
        }
        await atomicWrite(this.runsPath, text);
      });
    return this.writeChain;
  }

  /** Records a run as in flight. Only completed output is written, so a crash leaves no half JSON. */
  startRun(record: RunRecord): Promise<void> {
    this.records.push(record);
    const pending = this.persistRuns();
    void pending.catch((error) => console.error("[doorman] writing runs.jsonl", error));
    return pending;
  }

  finishRun(runId: string, patch: Partial<RunRecord>): Promise<void> {
    const record = this.records.find((item) => item.runId === runId);
    if (record) Object.assign(record, patch);
    const pending = this.persistRuns();
    void pending.catch((error) => console.error("[doorman] writing runs.jsonl", error));
    return pending;
  }

  recentRuns(limit: number, jobId?: string): RunRecord[] {
    const filtered = jobId
      ? this.records.filter((record) => record.jobId === jobId)
      : this.records;
    return filtered.slice(-limit);
  }

  /** Job ids whose latest run failed after the badge was last cleared. */
  failingJobIds(): string[] {
    const since = this.state.badgeClearedAt;
    const failing: string[] = [];
    for (const [jobId, runtime] of Object.entries(this.state.jobs)) {
      if (runtime.lastRunAt === null || runtime.lastRunAt <= since) continue;
      if (
        runtime.lastStatus === "failed" ||
        runtime.lastStatus === "launch_failed" ||
        runtime.lastStatus === "invalid_contract"
      ) {
        failing.push(jobId);
      }
    }
    return failing;
  }
}