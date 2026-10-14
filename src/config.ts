import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Load .env if present. Variables already set in the environment win.
if (existsSync(".env")) process.loadEnvFile(".env");

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing env var ${name}`);
  return v;
}

const auth = env("NONA_AUTH", "auto");
if (!["auto", "api", "subscription"].includes(auth)) {
  throw new Error(`NONA_AUTH must be auto | api | subscription, got "${auth}"`);
}

const budgetRaw = process.env.NONA_BUDGET_USD ?? "";
const budgetUsd = budgetRaw.trim() === "" ? undefined : Number(budgetRaw);
if (budgetUsd !== undefined && !(Number.isFinite(budgetUsd) && budgetUsd >= 0)) {
  throw new Error(`NONA_BUDGET_USD must be a number >= 0, got "${budgetRaw}"`);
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
  /** Max subtasks the planner may split an issue into. */
  maxSubtasks: Number(env("NONA_MAX_SUBTASKS", "6")),
  /** Which issues get a reviewer: complex (default) | all | none. */
  review: env("NONA_REVIEW", "complex") as "complex" | "all" | "none",
  /** Review → fix rounds before giving up and opening a draft PR. */
  reviewRounds: Number(env("NONA_REVIEW_ROUNDS", "2")),
  /** A single agent run is aborted after this many minutes. */
  agentTimeoutMin: Number(env("NONA_AGENT_TIMEOUT", "45")),
  /** Status line every N seconds. */
  heartbeatSec: Number(env("NONA_HEARTBEAT", "60")),
  /** Warn when an agent has produced no events for this many minutes. */
  stallWarnMin: Number(env("NONA_STALL_WARN", "5")),
  /** Where the clone and worktrees live. */
  workDir: resolve(env("NONA_WORKDIR", ".nona")),
  /**
   * auto: use API credits while ANTHROPIC_API_KEY works, switch to the subscription when they run out.
   * api / subscription: force one mode.
   */
  auth: auth as "auto" | "api" | "subscription",
  /** Claude Code CLI used in subscription mode. */
  claudeBin: env("NONA_CLAUDE_BIN", "claude"),
  /** Stop taking new issues once this much USD was spent in api mode (persisted). undefined = no cap. */
  budgetUsd,
  /** Pause after hitting a subscription limit when the reset time is unknown. */
  rateLimitPauseMin: Number(env("NONA_RATE_LIMIT_PAUSE", "30")),
};

/** Labels the harness uses to track state on an issue. */
export const labels = {
  wip: `${config.label}:wip`,
  done: `${config.label}:done`,
  failed: `${config.label}:failed`,
};
