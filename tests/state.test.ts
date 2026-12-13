import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateStore } from "../server/state";
import type { RunRecord } from "../shared/contracts";

const dirs: string[] = [];

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "doorman-state-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function runningRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "run-1",
    jobId: "job-1",
    jobName: "Job",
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
    target: { kind: "new", provider: "pi" },
    stdoutTail: "",
    stderrTail: "",
    error: null,
    trigger: "schedule",
    ...overrides,
  };
}

describe("StateStore restart recovery", () => {
  it("fails a run that was in flight and counts it once", async () => {
    const dir = await freshDir();
    const first = new StateStore(dir);
    await first.load();
    await first.startRun(runningRecord());
    await first.persist();

    const second = new StateStore(dir);
    await second.load();
    const record = second.recentRuns(10)[0];
    expect(record?.status).toBe("failed");
    expect(record?.reason).toBe("Daemon restarted before the run completed");
    const runtime = second.allJobs()["job-1"];
    expect(runtime?.runningRunId).toBeNull();
    expect(runtime?.consecutiveFailures).toBe(1);
    expect(runtime?.lastStatus).toBe("failed");
  });

  it("clears the failure badge and re-arms it only for newer failures", async () => {
    const dir = await freshDir();
    const store = new StateStore(dir);
    await store.load();
    const runtime = store.runtime("job-1");
    runtime.lastRunAt = Date.now();
    runtime.lastStatus = "failed";
    runtime.consecutiveFailures = 1;
    expect(store.failingJobIds()).toEqual(["job-1"]);

    store.clearBadge();
    expect(store.failingJobIds()).toEqual([]);

    runtime.lastRunAt = Date.now() + 1_000;
    expect(store.failingJobIds()).toEqual(["job-1"]);
  });

  it("prunes jobs missing from settings", async () => {
    const dir = await freshDir();
    const store = new StateStore(dir);
    await store.load();
    store.runtime("job-1");
    store.runtime("job-2");
    expect(store.prune(new Set(["job-2"]))).toBe(true);
    expect(Object.keys(store.allJobs())).toEqual(["job-2"]);
  });
});