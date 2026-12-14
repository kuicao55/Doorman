/**
 * Rules for the `managed` target: one receiver agent per period, reused until it gets too old,
 * fills its context window, or the job's provider/cwd changes.
 */

const DAY_MS = 86_400_000;

export interface ManagedUsageLike {
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

/** The few snapshot fields managed reuse looks at; keeps this module free of SDK types. */
export interface ManagedAgentLike {
  id: string;
  createdAt: string;
  /** Base provider id (`pi`), or `provider/model` in older snapshots. */
  provider: string;
  model?: string | null;
  cwd: string;
  workspaceId?: string;
  labels?: Record<string, string>;
  lastUsage?: ManagedUsageLike | null;
}

export interface ManagedRotationOptions {
  /** The resolved `provider/model` a new agent would get. */
  provider: string;
  /** Explicit model, when it is not already inside `provider`. */
  model?: string | null;
  /** The resolved working directory a new agent would get. */
  cwd: string;
  /** The workspace the job is bound to, or null when Paseo picks a workspace per agent. */
  workspaceId?: string | null;
  /** The label this period's agent should carry, e.g. `2026-12-13`. */
  period: string;
  maxAgeMs: number | null;
  rotateAtContextPercent: number | null;
  now: number;
}

function ymd(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `${at.getFullYear()}-${month}-${day}`;
}

/** ISO-8601 week, from the date's local calendar day. */
export function isoWeekLabel(at: Date): string {
  const date = new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((date.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * The period label in a managed agent's title: a day, ISO week, month, year, or `persistent`.
 * The label follows the configured lifetime, so a weekly job reads as `· 2026-W50`.
 */
export function managedPeriodLabel(maxAgeMs: number | null, at = new Date()): string {
  if (maxAgeMs === null) return "persistent";
  if (maxAgeMs <= 2 * DAY_MS) return ymd(at);
  if (maxAgeMs <= 9 * DAY_MS) return isoWeekLabel(at);
  if (maxAgeMs <= 45 * DAY_MS) {
    return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`;
  }
  return String(at.getFullYear());
}

/** `Nightly report · 2026-12-13`, so managed agents sort and search by period. */
export function managedAgentTitle(base: string, period: string): string {
  const trimmed = base.trim() || "Agent";
  return `${trimmed} · ${period}`;
}

/**
 * Paseo stores an agent's provider and model separately (`pi` + `magpie/group/...`), while
 * Doorman resolves a target as one `provider/model` string. Split both sides before comparing so
 * a slash-qualified target is not treated as a different provider on every launch.
 */
function agentIdentity(
  provider: string,
  model?: string | null,
): { provider: string; model: string | null } {
  const trimmed = provider.trim();
  const slash = trimmed.indexOf("/");
  const explicitModel = model?.trim() || null;
  if (slash > 0) {
    return {
      provider: trimmed.slice(0, slash),
      model: explicitModel ?? trimmed.slice(slash + 1),
    };
  }
  return { provider: trimmed, model: explicitModel };
}

/**
 * Why this agent should be replaced before the next prompt, or `null` when it is still the
 * right receiver.
 */
export function managedRotationReason(
  agent: ManagedAgentLike,
  options: ManagedRotationOptions,
): string | null {
  const expected = agentIdentity(options.provider, options.model);
  const actual = agentIdentity(agent.provider, agent.model);
  if (actual.provider !== expected.provider) {
    return `provider changed to ${expected.provider}`;
  }
  if (expected.model && actual.model && actual.model !== expected.model) {
    return `model changed to ${expected.model}`;
  }
  const workspaceId = options.workspaceId ?? null;
  if (workspaceId !== null) {
    if (agent.workspaceId !== workspaceId) {
      return `workspace changed to ${workspaceId}`;
    }
  } else if (agent.cwd !== options.cwd) {
    return `working directory changed to ${options.cwd}`;
  }
  const agentPeriod = agent.labels?.["doorman/period"];
  if (agentPeriod && agentPeriod !== options.period) {
    return `period changed to ${options.period}`;
  }

  if (options.maxAgeMs !== null) {
    const createdAt = Date.parse(agent.createdAt);
    if (!Number.isFinite(createdAt)) {
      return "the agent's creation time is unreadable";
    }
    if (options.now - createdAt >= options.maxAgeMs) {
      return `older than ${Math.round(options.maxAgeMs / 60_000)} minutes`;
    }
  }

  const percent = options.rotateAtContextPercent;
  if (percent !== null) {
    const max = agent.lastUsage?.contextWindowMaxTokens;
    const used = agent.lastUsage?.contextWindowUsedTokens;
    if (typeof max === "number" && max > 0 && typeof used === "number") {
      if (used >= (max * percent) / 100) {
        return `context at ${Math.round((used / max) * 100)}%`;
      }
    }
  }
  return null;
}