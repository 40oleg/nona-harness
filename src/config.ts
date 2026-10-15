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

export const config = {
  /** Target repository, "owner/name". */
  repo: env("NONA_REPO"),
  /** Issues with this label are candidates for the harness. */
  label: env("NONA_LABEL", "nona-agent"),
  /** Base branch PRs are opened against. Empty = repo default branch. */
  baseBranch: process.env.NONA_BASE_BRANCH ?? "",
  /** Seconds between polls of the issue list. */
  pollIntervalSec: Number(env("NONA_POLL_INTERVAL", "60")),
  /** How many agents may run at the same time. */
  maxParallel: Number(env("NONA_MAX_PARALLEL", "1")),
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
  /** Harness data: per-repo clones + worktrees, logs. */
  workDir: resolve(env("NONA_WORKDIR", ".nona")),
  /**
   * auto: use API credits while ANTHROPIC_API_KEY works, switch to the subscription when they run out.
   * api / subscription: force one mode.
   */
  auth: auth as "auto" | "api" | "subscription",
  /**
   * How agents test locally. targeted (default): only tests related to the change, with limited
   * test-runner concurrency — the full suite is left to CI. full: agents may run the whole suite.
   */
  testPolicy: env("NONA_TEST_POLICY", "targeted") as "targeted" | "full",
  /** Max parallel test processes agents may use (e.g. node --test --test-concurrency). */
  testConcurrency: Number(env("NONA_TEST_CONCURRENCY", "2")),
  /** OS priority of the harness and everything it spawns: low | below_normal | normal. */
  priority: env("NONA_PRIORITY", "below_normal") as "low" | "below_normal" | "normal",
  /** Every N minutes the status comment on each in-progress issue is refreshed on GitHub. */
  ghHeartbeatMin: Number(env("NONA_GH_HEARTBEAT", "30")),
  /** A wip issue whose status comment is older than this is considered abandoned and taken over. */
  staleMin: Number(env("NONA_STALE_AFTER", "75")),
  /** Claude Code CLI used in subscription mode. */
  claudeBin: env("NONA_CLAUDE_BIN", "claude"),
  /** Pause after hitting a subscription limit when the reset time is unknown. */
  rateLimitPauseMin: Number(env("NONA_RATE_LIMIT_PAUSE", "30")),
};

/** Labels the harness uses to track state on an issue. */
export const labels = {
  wip: `${config.label}:wip`,
  done: `${config.label}:done`,
  failed: `${config.label}:failed`,
};
