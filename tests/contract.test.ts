import { describe, expect, it } from "vitest";
import { expandTemplate, jobEnvironment, parseGate, truncateUtf8 } from "../server/run";
import type { Job } from "../shared/contracts";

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
      promptTruncated: false,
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

  it("rejects a launch with an empty prompt", () => {
    expect(parseGate('{"launch": true, "prompt": "   "}').kind).toBe("invalid");
    expect(parseGate('{"launch": true}').kind).toBe("invalid");
  });

  it("rejects an invalid target override", () => {
    const decision = parseGate('{"launch": true, "prompt": "x", "target": {"kind": "nope"}}');
    expect(decision.kind).toBe("invalid");
  });

  it("truncates prompt at 8 KB and flags it", () => {
    const prompt = "a".repeat(9_000);
    const decision = parseGate(JSON.stringify({ launch: true, prompt }));
    expect(decision.kind).toBe("launch");
    if (decision.kind !== "launch") return;
    expect(decision.promptTruncated).toBe(true);
    expect(Buffer.byteLength(decision.prompt, "utf8")).toBeLessThanOrEqual(8 * 1024);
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