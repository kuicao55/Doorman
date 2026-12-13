import { describe, expect, it } from "vitest";
import { parseUpdateCheckOutput, resolvePaseoCli } from "../server/update";

describe("update check", () => {
  it("reads the current revision", () => {
    const output = JSON.stringify([
      {
        id: "doorman",
        outcome: "current",
        current: { identity: { kind: "git" }, currentRevision: "abc1234" },
        target: { kind: "git", commit: "abc1234" },
      },
    ]);
    expect(parseUpdateCheckOutput(output)).toEqual({
      currentRevision: "abc1234",
      latestRevision: "abc1234",
      updateAvailable: false,
    });
  });

  it("reads an available Git update", () => {
    const output = JSON.stringify([
      {
        id: "doorman",
        outcome: "available",
        current: { identity: { kind: "git" }, currentRevision: "abc1234" },
        target: { kind: "git", commit: "def5678" },
      },
    ]);
    expect(parseUpdateCheckOutput(output)).toMatchObject({
      latestRevision: "def5678",
      updateAvailable: true,
    });
  });

  it("compares revisions even when the outcome is missing", () => {
    const output = JSON.stringify([
      {
        id: "doorman",
        current: { currentRevision: "abc1234" },
        target: { kind: "git", commit: "def5678" },
      },
    ]);
    expect(parseUpdateCheckOutput(output)?.updateAvailable).toBe(true);
  });

  it("rejects output that does not describe this plugin", () => {
    expect(parseUpdateCheckOutput("not json")).toBeNull();
    expect(parseUpdateCheckOutput(JSON.stringify([{ id: "someone-else" }]))).toBeNull();
  });

  it("does not offer an update for a directory install", () => {
    const output = JSON.stringify([
      {
        id: "doorman",
        outcome: "directory",
        current: { identity: { kind: "directory" }, currentRevision: "abc1234" },
      },
    ]);
    expect(parseUpdateCheckOutput(output)?.updateAvailable).toBe(false);
  });

  it("prefers the CLI path exported by the desktop app", () => {
    expect(resolvePaseoCli({ PASEO_CLI: "/custom/paseo" })).toBe("/custom/paseo");
  });
});