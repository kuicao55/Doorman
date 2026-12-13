import { describe, expect, it } from "vitest";
import { agentConfigFromProfile, findProfile, profileProvider } from "../server/agent-config";

describe("agent profiles", () => {
  it("copies a profile into an agent config", () => {
    const config = agentConfigFromProfile({
      id: "prof-1",
      name: "Deep work",
      provider: "claude",
      model: "opus-5-5",
      modeId: "plan",
      thinkingOptionId: "high",
      featureValues: { fast_mode: false },
      options: { service_tier: "standard" },
      systemPrompt: "Be brief.",
    });
    expect(config).toEqual({
      provider: "claude/opus-5-5",
      modeId: "plan",
      thinkingOptionId: "high",
      options: { fast_mode: false, service_tier: "standard" },
      systemPrompt: "Be brief.",
    });
  });

  it("keeps a bare provider when the profile names no model", () => {
    expect(profileProvider({ provider: "pi", model: "" })).toBe("pi");
    expect(profileProvider({ provider: " pi ", model: " magpie " })).toBe("pi/magpie");
    expect(agentConfigFromProfile({ id: "p", name: "P", provider: "pi" })).toEqual({
      provider: "pi",
    });
  });

  it("finds a profile by id and reports a missing one", () => {
    const profiles = [{ id: "a", name: "A", provider: "pi" }];
    expect(findProfile(profiles, "a")?.name).toBe("A");
    expect(findProfile(profiles, "missing")).toBeNull();
    expect(findProfile(undefined, "a")).toBeNull();
  });
});