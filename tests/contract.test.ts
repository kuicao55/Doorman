import { describe, expect, it } from "vitest";
import {
  composePrompt,
  executeJob,
  expandTemplate,
  jobEnvironment,
  parseGate,
  truncateUtf8,
} from "../server/run";
import { JobSchema, type Job } from "../shared/contracts";

describe("parseGate", () => {
  it("reads a quiet answer", () => {
    const decision = parseGate('{"launch": false, "reason": "nothing to do"}');
    expect(decision).toEqual({ kind: "quiet", reason: "nothing to do" });
  });

  it("reads a launch answer with optional fields", () => {
    const decision = parseGate(
      JSON.stringify({
        launch: true,
        prompt: "Do the thing",
        reason: "found work",
        title: "Thing doer",
        target: { kind: "agent", id: "agent-1" },
      }),
    );
    expect(decision).toMatchObject({
      kind: "launch",
      prompt: "Do the thing",
      reason: "found work",
      title: "Thing doer",
      target: { kind: "agent", id: "agent-1" },
    });
  });

  it("never launches without a boolean launch", () => {
    expect(parseGate("{}").kind).toBe("invalid");
    expect(parseGate('{"launch": "yes", "prompt": "x"}').kind).toBe("invalid");
  });

  it("rejects non-JSON, arrays, and empty output", () => {
    expect(parseGate("not json").kind).toBe("invalid");
    expect(parseGate("[1,2,3]").kind).toBe("invalid");
    expect(parseGate("   ").kind).toBe("invalid");
  });

  it("leaves an empty prompt for the job's optional prompt", () => {
    expect(parseGate('{"launch": true, "prompt": "   "}')).toMatchObject({
      kind: "launch",
      prompt: "   ",
    });
    expect(parseGate('{"launch": true}')).toMatchObject({ kind: "launch", prompt: "" });
  });

  it("rejects an invalid target override", () => {
    const decision = parseGate('{"launch": true, "prompt": "x", "target": {"kind": "nope"}}');
    expect(decision.kind).toBe("invalid");
  });
});

describe("composePrompt", () => {
  it("uses the base prompt alone when the script has none", () => {
    expect(composePrompt("Watch the inbox", "")).toEqual({
      prompt: "Watch the inbox",
      promptTruncated: false,
    });
  });

  it("uses the script prompt alone when the job has no base prompt", () => {
    expect(composePrompt("", "Summarize this")).toEqual({
      prompt: "Summarize this",
      promptTruncated: false,
    });
  });

  it("stacks the base prompt before the script prompt", () => {
    expect(composePrompt("Reply in Chinese.", "Summarize this")).toEqual({
      prompt: "Reply in Chinese.\n\nSummarize this",
      promptTruncated: false,
    });
  });

  it("is empty when neither side has text", () => {
    expect(composePrompt("   ", "")).toEqual({ prompt: "", promptTruncated: false });
  });

  it("caps the combined prompt at 8 KB and flags it", () => {
    const result = composePrompt("a".repeat(2_000), "b".repeat(9_000));
    expect(result.promptTruncated).toBe(true);
    expect(Buffer.byteLength(result.prompt, "utf8")).toBeLessThanOrEqual(8 * 1024);
  });
});

describe("job modes", () => {
  const base = {
    id: "job_test",
    name: "Test job",
    schedule: { kind: "every", everyMs: 30 * 60_000 },
    target: { kind: "new", provider: "pi" },
  };

  it("defaults to gate mode with no window", () => {
    const job = JobSchema.parse(base);
    expect(job.mode).toBe("script");
    expect(job.window).toBeNull();
    expect(job.agentPrompt).toBe("");
    expect(job.archiveOnFinish).toBe(true);
  });

  it("accepts a direct-agent job with a daily window", () => {
    const job = JobSchema.parse({
      ...base,
      mode: "agent",
      agentPrompt: "Check the queue",
      window: { startMinute: 6 * 60, endMinute: 23 * 60 },
    });
    expect(job.mode).toBe("agent");
    expect(job.window).toEqual({ startMinute: 360, endMinute: 1_380 });
  });

  it("fails an agent job with no prompt before asking for a Paseo connection", async () => {
    const job = JobSchema.parse({ ...base, mode: "agent" });
    const result = await executeJob(job, {
      getPaseo: async () => {
        throw new Error("should not need a connection");
      },
      runId: "run_test",
      lastLaunchFailed: false,
      previousAgentId: null,
    });
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/prompt/i);
  });
});

describe("script job prompts", () => {
  const scriptJob = (agentPrompt: string, json: string): Job =>
    JobSchema.parse({
      id: "job_test",
      name: "Prompt test",
      schedule: { kind: "every", everyMs: 30 * 60_000 },
      command: process.execPath,
      args: ["-e", `console.log(JSON.stringify(${json}))`],
      agentPrompt,
      target: { kind: "new", provider: "pi/test-model" },
    });

  const fakePaseo = (created: Array<Record<string, unknown>>) =>
    ({
      agents: {
        create: async (options: Record<string, unknown>) => {
          created.push(options);
          return { id: "agent_test" };
        },
        ref: () => ({ archive: async () => ({ archivedAt: "now" }) }),
      },
    }) as never;

  const run = (job: Job, created: Array<Record<string, unknown>>) =>
    executeJob(job, {
      getPaseo: async () => fakePaseo(created),
      runId: "run_test",
      lastLaunchFailed: false,
      previousAgentId: null,
    });

  it("uses the job prompt when the script only says launch: true", async () => {
    const created: Array<Record<string, unknown>> = [];
    const result = await run(scriptJob("Watch the inbox", '{"launch": true}'), created);
    expect(result.status).toBe("launched");
    expect(created[0]?.prompt).toBe("Watch the inbox");
  });

  it("stacks the job prompt and the script prompt", async () => {
    const created: Array<Record<string, unknown>> = [];
    const result = await run(
      scriptJob("Reply in Chinese.", '{"launch": true, "prompt": "Summarize this"}'),
      created,
    );
    expect(result.status).toBe("launched");
    expect(created[0]?.prompt).toBe("Reply in Chinese.\n\nSummarize this");
  });

  it("rejects a launch when neither side has a prompt", async () => {
    const created: Array<Record<string, unknown>> = [];
    const result = await run(scriptJob("   ", '{"launch": true}'), created);
    expect(result.status).toBe("invalid_contract");
    expect(created).toHaveLength(0);
  });
});

describe("template expansion", () => {
  it("expands ${VAR} and empties unknown names", () => {
    expect(expandTemplate("${REPO}/src ${MISSING}", { REPO: "/work/repo" })).toBe("/work/repo/src ");
  });

  it("expands job env values from the daemon environment", () => {
    process.env.DOORMAN_TEST_BASE = "/base";
    const job = {
      env: { A: "${DOORMAN_TEST_BASE}/a", B: "${A}/b" },
    } as unknown as Job;
    const env = jobEnvironment(job);
    expect(env.A).toBe("/base/a");
    expect(env.B).toBe("/base/a/b");
    delete process.env.DOORMAN_TEST_BASE;
  });
});

describe("truncateUtf8", () => {
  it("does not split a code point", () => {
    const text = "你好";
    expect(Buffer.byteLength(truncateUtf8(text, 4), "utf8")).toBeLessThanOrEqual(4);
  });
});