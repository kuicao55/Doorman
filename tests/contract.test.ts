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
    expect(job.workspaceId).toBeNull();
    expect(job.workspaceName).toBeNull();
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

describe("managed agent target", () => {
  const DAY = 86_400_000;
  const managedJob = (target: Record<string, unknown> = {}) =>
    JobSchema.parse({
      id: "job_managed",
      name: "Daily report",
      mode: "agent",
      schedule: { kind: "every", everyMs: 60_000 },
      agentPrompt: "Reply OK",
      target: {
        kind: "managed",
        provider: "pi/test-model",
        maxAgeMs: DAY,
        rotateAtContextPercent: 90,
        ...target,
      },
    });

  const existing = (overrides: Record<string, unknown> = {}) => ({
    id: "agent_old",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    provider: "pi/test-model",
    cwd: process.cwd(),
    archivedAt: null,
    lastUsage: { contextWindowMaxTokens: 1_000, contextWindowUsedTokens: 100 },
    ...overrides,
  });

  const fake = (agents: unknown[]) => {
    const created: Array<Record<string, unknown>> = [];
    const archived: string[] = [];
    const sent: Array<{ id: string; text: string }> = [];
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        create: async (options: Record<string, unknown>) => {
          created.push(options);
          return { id: "agent_new" };
        },
        ref: (id: string) => ({
          send: async (text: string) => {
            sent.push({ id, text });
          },
          archive: async () => {
            archived.push(id);
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          agents: {
            create: async (options: Record<string, unknown>) => {
              created.push({ ...options, workspaceId });
              return { id: "agent_new" };
            },
          },
        }),
      },
    };
    return { paseo, created, archived, sent };
  };

  const run = async (job: Job, agents: unknown[]) => {
    const harness = fake(agents);
    const result = await executeJob(job, {
      getPaseo: async () => harness.paseo as never,
      runId: "run_test",
      lastLaunchFailed: false,
      previousAgentId: null,
    });
    return { result, ...harness };
  };

  it("reuses a fresh agent instead of creating another", async () => {
    const { result, created, sent } = await run(managedJob(), [existing()]);
    expect(result.status).toBe("launched");
    expect(result.agentId).toBe("agent_old");
    expect(created).toHaveLength(0);
    expect(sent).toEqual([{ id: "agent_old", text: "Reply OK" }]);
  });

  it("reuses an agent whose provider and model Paseo reports separately", async () => {
    const { result, created, sent } = await run(managedJob(), [
      existing({ provider: "pi", model: "test-model" }),
    ]);
    expect(result.status).toBe("launched");
    expect(result.agentId).toBe("agent_old");
    expect(created).toHaveLength(0);
    expect(sent).toEqual([{ id: "agent_old", text: "Reply OK" }]);
  });

  it("creates a period-named agent that survives its first turn", async () => {
    const { result, created } = await run(managedJob(), []);
    expect(result.status).toBe("launched");
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toMatch(/^Daily report · \d{4}-\d{2}-\d{2}$/u);
    expect(created[0]?.autoArchive).toBe(false);
    expect(created[0]?.labels).toMatchObject({ "doorman/managed": "1" });
    expect(created[0]?.metadata).toMatchObject({ managed: "true" });
  });

  it("archives an expired agent and starts the next period", async () => {
    const { result, created, archived } = await run(managedJob(), [
      existing({ createdAt: new Date(Date.now() - 2 * DAY).toISOString() }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual(["agent_old"]);
    expect(created).toHaveLength(1);
  });

  it("defers rotation rather than archiving a running agent", async () => {
    const { result, created, archived, sent } = await run(managedJob(), [
      existing({
        status: "running",
        createdAt: new Date(Date.now() - 2 * DAY).toISOString(),
      }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual([]);
    expect(created).toHaveLength(0);
    expect(sent).toEqual([{ id: "agent_old", text: "Reply OK" }]);
  });

  it("rotates when the context window is nearly full", async () => {
    const { result, created, archived } = await run(managedJob(), [
      existing({ lastUsage: { contextWindowMaxTokens: 1_000, contextWindowUsedTokens: 950 } }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual(["agent_old"]);
    expect(created).toHaveLength(1);
  });

  it("starts a new period even when the old agent is still young", async () => {
    const { result, created, archived } = await run(managedJob(), [
      existing({ labels: { "doorman/period": "1999-01-01" } }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual(["agent_old"]);
    expect(created).toHaveLength(1);
  });

  it("starts fresh when the job's provider changed", async () => {
    const { result, created, archived } = await run(managedJob(), [
      existing({ provider: "claude/other" }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual(["agent_old"]);
    expect(created).toHaveLength(1);
  });

  it("keeps reusing an agent in its bound workspace even when cwd differs", async () => {
    const job = managedJob({ cwd: "/work/elsewhere" });
    job.workspaceId = "ws_1";
    job.workspaceName = "Ops";
    const { result, created, sent } = await run(job, [
      existing({ workspaceId: "ws_1", cwd: "/work/original" }),
    ]);
    expect(result.status).toBe("launched");
    expect(created).toHaveLength(0);
    expect(sent).toEqual([{ id: "agent_old", text: "Reply OK" }]);
  });

  it("replaces an expired managed agent inside the same workspace", async () => {
    const job = managedJob();
    job.workspaceId = "ws_1";
    job.workspaceName = "Ops";
    const { result, created, archived } = await run(job, [
      existing({
        workspaceId: "ws_1",
        createdAt: new Date(Date.now() - 2 * DAY).toISOString(),
      }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual(["agent_old"]);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ workspaceId: "ws_1" });
    expect(created[0]?.cwd).toBeUndefined();
  });

  it("rotates a managed agent that lives in another workspace", async () => {
    const job = managedJob();
    job.workspaceId = "ws_1";
    const { result, created, archived } = await run(job, [
      existing({ workspaceId: "ws_old" }),
    ]);
    expect(result.status).toBe("launched");
    expect(archived).toEqual(["agent_old"]);
    expect(created[0]).toMatchObject({ workspaceId: "ws_1" });
  });

  it("creates a new-target agent inside the bound workspace", async () => {
    const job = JobSchema.parse({
      id: "job_ws",
      name: "Workspace job",
      mode: "agent",
      schedule: { kind: "every", everyMs: 60_000 },
      agentPrompt: "Reply OK",
      workspaceId: "ws_1",
      workspaceName: "Ops",
      target: { kind: "new", provider: "pi/test-model" },
    });
    const { result, created } = await run(job, []);
    expect(result.status).toBe("launched");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ workspaceId: "ws_1", prompt: "Reply OK" });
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