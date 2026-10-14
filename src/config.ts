import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Load .env if present. Variables already set in the environment win.
if (existsSync(".env")) process.loadEnvFile(".env");

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing env var ${name}`);
  return v;
}

export const config = {
  /** Target repository, "owner/name". */
  repo: env("NONA_REPO"),
  /** Issues with this label are candidates for the harness. */
  label: env("NONA_LABEL", "nona"),
  /** Base branch PRs are opened against. Empty = repo default branch. */
  baseBranch: process.env.NONA_BASE_BRANCH ?? "",
  /** Seconds between polls of the issue list. */
  pollIntervalSec: Number(env("NONA_POLL_INTERVAL", "60")),
  /** How many agents may run at the same time. */
  maxParallel: Number(env("NONA_MAX_PARALLEL", "2")),
  /** Hard cap on agent turns per issue. */
  maxTurns: Number(env("NONA_MAX_TURNS", "80")),
  /** Model alias or id passed to the Agent SDK. Empty = SDK default. */
  model: process.env.NONA_MODEL ?? "",
  /** Where the clone and worktrees live. */
  workDir: resolve(env("NONA_WORKDIR", ".nona")),
};

/** Labels the harness uses to track state on an issue. */
export const labels = {
  wip: `${config.label}:wip`,
  done: `${config.label}:done`,
  failed: `${config.label}:failed`,
};
