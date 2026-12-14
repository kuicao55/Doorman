import { describe, expect, it } from "vitest";
import {
  isoWeekLabel,
  managedAgentTitle,
  managedPeriodLabel,
  managedRotationReason,
} from "../server/managed";

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe("managed period labels", () => {
  const at = new Date(2026, 11, 13, 12, 0, 0);

  it("uses a day for daily lifetimes", () => {
    expect(managedPeriodLabel(DAY, at)).toBe("2026-12-13");
    expect(managedPeriodLabel(2 * DAY, at)).toBe("2026-12-13");
  });

  it("uses an ISO week for weekly lifetimes", () => {
    expect(managedPeriodLabel(7 * DAY, at)).toBe(isoWeekLabel(at));
    expect(isoWeekLabel(new Date(2026, 0, 1))).toBe("2026-W01");
    expect(isoWeekLabel(new Date(2026, 0, 5))).toBe("2026-W02");
  });

  it("uses a month, then a year, for longer lifetimes", () => {
    expect(managedPeriodLabel(30 * DAY, at)).toBe("2026-12");
    expect(managedPeriodLabel(365 * DAY, at)).toBe("2026");
  });

  it("marks an unlimited lifetime as persistent", () => {
    expect(managedPeriodLabel(null, at)).toBe("persistent");
  });

  it("puts the period in the title", () => {
    expect(managedAgentTitle("Nightly report", "2026-12-13")).toBe(
      "Nightly report · 2026-12-13",
    );
    expect(managedAgentTitle("   ", "persistent")).toBe("Agent · persistent");
  });
});

describe("managed rotation", () => {
  const base = {
    id: "agent_1",
    createdAt: new Date(Date.now() - HOUR).toISOString(),
    provider: "pi/test-model",
    cwd: "/work/project",
    labels: { "doorman/period": "2026-12-13" },
    lastUsage: { contextWindowMaxTokens: 1_000, contextWindowUsedTokens: 100 },
  };
  const options = {
    provider: "pi/test-model",
    cwd: "/work/project",
    period: "2026-12-13",
    maxAgeMs: DAY,
    rotateAtContextPercent: 90 as number | null,
    now: Date.now(),
  };

  it("keeps an agent that is fresh, below the context limit, and on the same target", () => {
    expect(managedRotationReason(base, options)).toBeNull();
  });

  it("rotates when the provider or working directory changed", () => {
    expect(
      managedRotationReason({ ...base, provider: "claude/other" }, options),
    ).toMatch(/provider changed/u);
    expect(managedRotationReason({ ...base, cwd: "/work/elsewhere" }, options)).toMatch(
      /working directory/u,
    );
  });

  it("matches a slash-qualified target against Paseo's split provider and model", () => {
    const slashOptions = {
      ...options,
      provider: "pi/magpie/group/auto-deepseek-stable",
    };
    expect(
      managedRotationReason(
        {
          ...base,
          provider: "pi",
          model: "magpie/group/auto-deepseek-stable",
          lastUsage: { contextWindowMaxTokens: 1_000, contextWindowUsedTokens: 100 },
        },
        slashOptions,
      ),
    ).toBeNull();
    expect(
      managedRotationReason(
        { ...base, provider: "pi", model: "magpie/group/other-model" },
        slashOptions,
      ),
    ).toBe("model changed to magpie/group/auto-deepseek-stable");
  });

  it("rotates when a bound job's workspace differs, and ignores cwd inside that workspace", () => {
    const bound = { ...options, workspaceId: "ws_1" };
    expect(managedRotationReason({ ...base, workspaceId: "ws_1", cwd: "/other" }, bound)).toBeNull();
    expect(
      managedRotationReason({ ...base, workspaceId: "ws_2" }, bound),
    ).toMatch(/workspace changed/u);
    expect(managedRotationReason({ ...base, workspaceId: undefined }, bound)).toMatch(
      /workspace changed/u,
    );
  });

  it("rotates when the period label changed", () => {
    expect(
      managedRotationReason(base, { ...options, period: "2026-12-14" }),
    ).toBe("period changed to 2026-12-14");
  });

  it("rotates when the agent is older than its lifetime", () => {
    expect(
      managedRotationReason(
        { ...base, createdAt: new Date(Date.now() - 2 * DAY).toISOString() },
        options,
      ),
    ).toMatch(/older than/u);
  });

  it("keeps an old agent when the lifetime is unlimited", () => {
    const old = { ...base, createdAt: new Date(Date.now() - 30 * DAY).toISOString() };
    expect(managedRotationReason(old, { ...options, maxAgeMs: null })).toBeNull();
  });

  it("rotates at or above the context threshold", () => {
    expect(
      managedRotationReason(
        { ...base, lastUsage: { contextWindowMaxTokens: 1_000, contextWindowUsedTokens: 900 } },
        options,
      ),
    ).toBe("context at 90%");
  });

  it("ignores the threshold when it is off or the provider sends no usage", () => {
    const full = {
      ...base,
      lastUsage: { contextWindowMaxTokens: 1_000, contextWindowUsedTokens: 990 },
    };
    expect(managedRotationReason(full, { ...options, rotateAtContextPercent: null })).toBeNull();
    expect(managedRotationReason({ ...base, lastUsage: null }, options)).toBeNull();
  });
});