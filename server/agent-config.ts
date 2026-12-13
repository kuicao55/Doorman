/**
 * Copies a saved Paseo agent profile into the config `agents.create` accepts.
 *
 * Profile field names mirror the agent session config on purpose, so applying a profile is a
 * copy rather than a translation. `systemPrompt` is creation-only and safe here: Doorman only
 * creates agents, it never applies a profile to a running one.
 */

export interface AgentProfileLike {
  id: string;
  name: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  options?: Record<string, unknown>;
  systemPrompt?: string;
}

export interface ProfileAgentConfig {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  options?: Record<string, unknown>;
  systemPrompt?: string;
}

/** `provider/model` when the profile names a model, otherwise the bare provider. */
export function profileProvider(profile: Pick<AgentProfileLike, "provider" | "model">): string {
  const provider = profile.provider.trim();
  const model = profile.model?.trim();
  if (!provider) return "";
  return model ? `${provider}/${model}` : provider;
}

export function agentConfigFromProfile(profile: AgentProfileLike): ProfileAgentConfig {
  const config: ProfileAgentConfig = { provider: profileProvider(profile) };
  if (profile.modeId) config.modeId = profile.modeId;
  if (profile.thinkingOptionId) config.thinkingOptionId = profile.thinkingOptionId;
  const options = { ...profile.featureValues, ...profile.options };
  if (Object.keys(options).length > 0) config.options = options;
  if (profile.systemPrompt) config.systemPrompt = profile.systemPrompt;
  return config;
}

export function findProfile(
  profiles: AgentProfileLike[] | undefined,
  profileId: string,
): AgentProfileLike | null {
  if (!profiles) return null;
  return profiles.find((profile) => profile.id === profileId) ?? null;
}