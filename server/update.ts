import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand, spawnProcess } from "@getpaseo/plugin/server";
import type { UpdateApplyResult, UpdateCheckResult } from "../shared/contracts";

/**
 * Updating the plugin from its own Git source.
 *
 * The Paseo CLI owns the reviewed update flow: `--check` resolves the remote commit, `--yes`
 * installs it. Doorman only shells out to that CLI on the daemon host; the daemon then stops
 * this plugin process to load the new revision.
 */

const PLUGIN_ID = "doorman";
const CHECK_TIMEOUT_MS = 60_000;
const APPLY_DELAY_MS = 1_500;

/** The CLI path the desktop app exported, then the usual macOS bundle locations, then PATH. */
export function resolvePaseoCli(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PASEO_CLI?.trim();
  if (configured) return configured;
  const candidates = [
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
    join(homedir(), "Applications/Paseo.app/Contents/Resources/bin/paseo"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? "paseo";
}

export interface ParsedUpdate {
  currentRevision: string | null;
  latestRevision: string | null;
  updateAvailable: boolean;
}

/** Reads one entry of `paseo plugin update --check --json`. */
export function parseUpdateCheckOutput(stdout: string): ParsedUpdate | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const entry = entries.find(
    (candidate): candidate is Record<string, unknown> =>
      Boolean(candidate) &&
      typeof candidate === "object" &&
      (candidate as Record<string, unknown>).id === PLUGIN_ID,
  );
  if (!entry) return null;

  const current = entry.current as Record<string, unknown> | undefined;
  const target = entry.target as Record<string, unknown> | undefined;
  const currentRevision =
    typeof current?.currentRevision === "string" ? current.currentRevision : null;
  const latestRevision =
    target?.kind === "git" && typeof target.commit === "string"
      ? target.commit
      : target?.kind === "npm" && typeof target.version === "string"
        ? target.version
        : null;
  const outcome = typeof entry.outcome === "string" ? entry.outcome.toLowerCase() : "";
  const revisionDiff = Boolean(
    currentRevision && latestRevision && currentRevision !== latestRevision,
  );
  // Directory installs have no target revision, and an unknown outcome must not invent an update.
  const explicitlyAvailable =
    outcome.includes("available") || outcome.includes("outdated") || outcome === "update";
  return {
    currentRevision,
    latestRevision,
    updateAvailable: revisionDiff || explicitlyAvailable,
  };
}

function errorDetail(error: unknown): string {
  if (error && typeof error === "object") {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim()) return stdout.trim();
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

/** `paseo plugin update doorman --check --json`, on the daemon host. Never throws. */
export async function checkForUpdate(): Promise<UpdateCheckResult> {
  try {
    const result = await execCommand(
      resolvePaseoCli(),
      ["plugin", "update", PLUGIN_ID, "--check", "--json"],
      { timeout: CHECK_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
    );
    const parsed = parseUpdateCheckOutput(result.stdout);
    if (!parsed) {
      const output = (result.stdout || result.stderr).trim().slice(0, 300);
      return {
        currentRevision: null,
        latestRevision: null,
        updateAvailable: false,
        error: output
          ? `Unexpected output from the Paseo CLI: ${output}`
          : "The Paseo CLI returned no update information",
      };
    }
    return { ...parsed, error: null };
  } catch (error) {
    return {
      currentRevision: null,
      latestRevision: null,
      updateAvailable: false,
      error: `Could not check for updates: ${errorDetail(error)}`,
    };
  }
}

/**
 * Starts `paseo plugin update doorman --yes` shortly after replying, detached from this process.
 *
 * The command installs the new checkout and stops this plugin; returning first lets the RPC
 * response reach the client.
 */
export function applyUpdate(delayMs = APPLY_DELAY_MS): UpdateApplyResult {
  const cli = resolvePaseoCli();
  if (cli.includes("/") && !existsSync(cli)) {
    return { started: false, error: `The Paseo CLI was not found at ${cli}` };
  }
  setTimeout(() => {
    try {
      const child = spawnProcess(cli, ["plugin", "update", PLUGIN_ID, "--yes"], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
      console.log("[doorman] update started");
    } catch (error) {
      console.error("[doorman] starting update", error);
    }
  }, Math.max(0, delayMs));
  return { started: true, error: null };
}