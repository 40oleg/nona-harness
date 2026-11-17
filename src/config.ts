import "../scripts/environment.mjs";
import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoEnv = process.env.NONA_REPO ? `repos/${process.env.NONA_REPO.replace("/", "__")}.env` : "";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing env var ${name}`);
  return v;
}

const provider = env("NONA_PROVIDER", "claude");
if (!["claude", "codex"].includes(provider))
  throw new Error("NONA_PROVIDER must be claude | codex");
const codexArgs: unknown = provider === "codex" ? JSON.parse(process.env.NONA_CODEX_ARGS || "[]") : [];
if (!Array.isArray(codexArgs) || !codexArgs.every((arg) => typeof arg === "string"))
  throw new Error("NONA_CODEX_ARGS must be a JSON array of command prefix strings");
const codexConfig: unknown = provider === "codex" ? JSON.parse(process.env.NONA_CODEX_CONFIG || "[]") : [];
if (!Array.isArray(codexConfig) || !codexConfig.every((entry) => typeof entry === "string"))
  throw new Error("NONA_CODEX_CONFIG must be a JSON array of key=value strings");

const auth = env("NONA_AUTH", "subscription");
if (!["auto", "api", "subscription"].includes(auth)) {
  throw new Error(`NONA_AUTH must be auto | api | subscription, got "${auth}"`);
}

const workAhead = Number(env("NONA_WORK_AHEAD", "0"));
if (workAhead !== 0) throw new Error("NONA_WORK_AHEAD must be 0: finish the current release before starting another milestone");
const releaseEnforcementFloorConfigured = process.env.NONA_RELEASE_ENFORCEMENT_FLOOR !== undefined;
const releaseEnforcementFloor = env("NONA_RELEASE_ENFORCEMENT_FLOOR", "v0.0.0");
if (!/^v?\d+\.\d+\.\d+$/.test(releaseEnforcementFloor))
  throw new Error("NONA_RELEASE_ENFORCEMENT_FLOOR must be a version such as v0.34.0");
const releaseWorkflow = env("NONA_RELEASE_WORKFLOW", "release.yml");
if (!/^[\w.-]+\.ya?ml$/.test(releaseWorkflow))
  throw new Error("NONA_RELEASE_WORKFLOW must be a workflow filename such as release.yml");
let releaseRequiredAssets: unknown;
try { releaseRequiredAssets = JSON.parse(process.env.NONA_RELEASE_REQUIRED_ASSETS ?? "[]"); }
catch { throw new Error("NONA_RELEASE_REQUIRED_ASSETS must be a JSON array of asset name templates"); }
if (!Array.isArray(releaseRequiredAssets) || !releaseRequiredAssets.every((name) =>
  typeof name === "string" && name.trim() === name && name.length > 0 &&
  !/[{}\/\\*?]/.test(name.replaceAll("{tag}", "").replaceAll("{version}", ""))))
  throw new Error("NONA_RELEASE_REQUIRED_ASSETS must contain exact asset names with optional {tag} / {version} placeholders");
let releaseIssueLabels: unknown;
try { releaseIssueLabels = JSON.parse(process.env.NONA_RELEASE_ISSUE_LABELS ?? '["documentation"]'); }
catch { throw new Error("NONA_RELEASE_ISSUE_LABELS must be a JSON array of label names"); }
if (!Array.isArray(releaseIssueLabels) || releaseIssueLabels.length === 0 || !releaseIssueLabels.every((name) =>
  typeof name === "string" && name.length > 0 && name.trim() === name))
  throw new Error("NONA_RELEASE_ISSUE_LABELS must be a nonempty JSON array of label names");
const releaseTypes = [...new Set((releaseIssueLabels as string[]).filter((name) => ["bug", "enhancement", "documentation"].includes(name)))];
if (releaseTypes.length > 1 || (env("NONA_REPO").toLowerCase() === "40oleg/nona" && releaseTypes.length !== 1))
  throw new Error("NONA_RELEASE_ISSUE_LABELS must select exactly one issue type for Nona and never contradictory types");

export const config = {
  /** Codex reuses its saved CLI login; the Claude transport remains the default. */
  provider: provider as "claude" | "codex",
  codexBin: env("NONA_CODEX_BIN", "codex"),
  codexArgs: codexArgs as string[],
  codexConfig: codexConfig as string[],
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
  maxTurns: Number(env("NONA_MAX_TURNS", "200")),
  /** Max subtasks the planner may split an issue into. */
  maxSubtasks: Number(env("NONA_MAX_SUBTASKS", "6")),
  /** Which issues get a reviewer: complex (default) | all | none. */
  review: env("NONA_REVIEW", "complex") as "complex" | "all" | "none",
  /** Review → fix rounds before giving up and opening a draft PR. */
  reviewRounds: Number(env("NONA_REVIEW_ROUNDS", "2")),
  /** A single agent run is aborted after this many minutes. */
  agentTimeoutMin: Number(env("NONA_AGENT_TIMEOUT", "90")),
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
  testConcurrency: Number(env("NONA_TEST_CONCURRENCY", env("NONA_REPO").toLowerCase() === "40oleg/nona" ? "1" : "2")),
  /** OS priority of the harness and everything it spawns: low | below_normal | normal. */
  priority: env("NONA_PRIORITY", "below_normal") as "low" | "below_normal" | "normal",
  /** Every N minutes the status comment on each in-progress issue is refreshed on GitHub. */
  ghHeartbeatMin: Number(env("NONA_GH_HEARTBEAT", "30")),
  /** Legacy observation setting. Recovery of an existing claim requires operator verification. */
  staleMin: Number(env("NONA_STALE_AFTER", "75")),
  /** Merge the harness's own PRs once CI is green (draft PRs are never merged). */
  autoMerge: env("NONA_AUTO_MERGE", "true") === "true",
  /** Release PR → tag → verify published release/workflow/assets → close milestone. */
  autoRelease: env("NONA_AUTO_RELEASE", "true") === "true",
  /** Before this version, historical tagged releases retain the old completion convention. */
  releaseEnforcementFloor,
  /** An explicitly configured floor is a known release anchor; the generic fallback is only a threshold. */
  releaseEnforcementFloorConfigured,
  /** Tag-push workflow required to succeed on the peeled tag commit. */
  releaseWorkflow,
  /** Exact uploaded asset names; {tag} includes v, {version} does not. */
  releaseRequiredAssets: releaseRequiredAssets as string[],
  /** Established type/topic labels applied alongside the queue and release labels at creation. */
  releaseIssueLabels: releaseIssueLabels as string[],
  /** squash | merge | rebase — falls back to what the repo allows. */
  mergeMethod: env("NONA_MERGE_METHOD", "squash") as "squash" | "merge" | "rebase",
  /** How many times an agent may try to fix failing CI on a PR before giving up; 0 = never give up. */
  ciFixAttempts: Number(env("NONA_CI_FIX_ATTEMPTS", "0")),
  /** Legacy setting name: grace after pushes while checks may still describe the old head. Never permits merging without CI. */
  noCiWaitMin: Number(env("NONA_NO_CI_WAIT", "10")),
  /**
   * Extra label the target repo uses to claim issues (e.g. "blocked" when its AGENTS.md says so).
   * Added on claim, removed when done/released; issues carrying it are never taken.
   */
  claimLabel: process.env.NONA_CLAIM_LABEL ?? "",
  /** Commit author/committer for every commit (harness and agents): "Name <email>". */
  gitAuthor: process.env.NONA_GIT_AUTHOR ?? "",
  /** Let agents add their Co-Authored-By / session trailers to commits and PRs. */
  agentAttribution: env("NONA_AGENT_ATTRIBUTION", "false") === "true",
  /**
   * Who may give work to the harness. An issue is taken only if its author is trusted, or a trusted
   * user commented the approve command on it. Default: the GitHub account gh is logged in as.
   */
  trustedUsers: (process.env.NONA_TRUSTED_USERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** Comment a trusted user posts to approve an issue written by someone else. */
  approveCommand: env("NONA_APPROVE_COMMAND", "/nona approve"),
  /**
   * Versions ship in order, so an issue of the current version without the harness label would block
   * it forever. Adopt those (trusted author, nobody on it): the harness label is added and they are
   * worked on like any other.
   */
  adoptVersionIssues: env("NONA_ADOPT_VERSION_ISSUES", "true") === "true",
  /** Deprecated compatibility setting: claimed blockers now stay in their milestone regardless of age. */
  foreignStaleHours: Number(env("NONA_FOREIGN_STALE_HOURS", "12")),
  /** Strict serial releases: nonzero work-ahead is rejected at startup. */
  workAhead,
  /** A failed issue of the current version blocks the release: it is retried this many times. */
  versionRetries: Number(env("NONA_VERSION_RETRIES", "3")),
  /** Max issues per version (milestone), not counting its release issue. */
  versionSize: Number(env("NONA_VERSION_SIZE", "6")),
  /** When a step runs out of turns or time, its partial work is kept and a new agent continues it this many times. */
  stepContinuations: Number(env("NONA_STEP_CONTINUATIONS", "2")),
  /** Pause after a network failure (GitHub / API unreachable), minutes. */
  networkPauseMin: Number(env("NONA_NETWORK_PAUSE", "5")),
  /** Windows: keep the computer from sleeping on idle while the harness runs. */
  preventSleep: env("NONA_PREVENT_SLEEP", "true") === "true",
  /** Claude Code CLI used in subscription mode. */
  claudeBin: env("NONA_CLAUDE_BIN", "claude"),
  /** Pause after hitting a subscription limit when the reset time is unknown. */
  rateLimitPauseMin: Number(env("NONA_RATE_LIMIT_PAUSE", "30")),
  repoEnvFile: repoEnv && existsSync(repoEnv) ? repoEnv : "",
};

export const isNona = config.repo.toLowerCase() === "40oleg/nona";
if (isNona) {
  if (!Number.isInteger(config.maxParallel) || config.maxParallel < 1 || config.maxParallel > 3)
    throw new Error("NONA_MAX_PARALLEL must be an integer from 1 to 3 for Nona");
  if (config.testPolicy !== "targeted") throw new Error("NONA_TEST_POLICY must be targeted for Nona");
  if (config.testConcurrency !== 1) throw new Error("NONA_TEST_CONCURRENCY must be 1 for Nona");
  if (config.priority !== "below_normal") throw new Error("NONA_PRIORITY must be below_normal for Nona");
}

export function assertNoOperatorHold(): void {
  const checkoutState = fileURLToPath(new URL("../.nona", import.meta.url));
  for (const directory of new Set([checkoutState, resolve(".nona"), config.workDir])) {
    const hold = resolve(directory, "operator-hold.json");
    if (lstatSync(hold, { throwIfNoEntry: false })) throw new Error(`Controller startup held by ${hold}`);
  }
}

// Commit identity for everything we spawn (git, agents): env vars beat any git config.
{
  const m = /^\s*(.+?)\s*<([^>]+)>\s*$/.exec(config.gitAuthor);
  if (config.gitAuthor && !m) throw new Error(`NONA_GIT_AUTHOR must look like "Name <email>", got "${config.gitAuthor}"`);
  const [name, email] = m ? [m[1], m[2]] : ["nona", "nona@users.noreply.github.com"];
  process.env.GIT_AUTHOR_NAME = name;
  process.env.GIT_AUTHOR_EMAIL = email;
  process.env.GIT_COMMITTER_NAME = name;
  process.env.GIT_COMMITTER_EMAIL = email;
}

/** Labels the harness uses to track state on an issue. */
export const labels = {
  wip: `${config.label}:wip`,
  done: `${config.label}:done`,
  failed: `${config.label}:failed`,
  /** Marks the issue that prepares a version's release. */
  release: `${config.label}:release`,
};
