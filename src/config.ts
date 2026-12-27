import { isNonaTarget } from "./nona-target.js";
import { repoEnv } from "../scripts/environment.mjs";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { parseEnv } from "node:util";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing env var ${name}`);
  return v;
}

function choice<T extends string>(name: string, fallback: T, values: T[]): T {
  const value = env(name, fallback);
  if (!values.includes(value as T)) throw new Error(`${name} must be ${values.join(" | ")}`);
  return value as T;
}

function flag(name: string, fallback: boolean): boolean {
  return choice(name, fallback ? "true" : "false", ["true", "false"]) === "true";
}

function count(name: string, fallback: number, minimum = 1): number {
  const raw = env(name, String(fallback));
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < minimum)
    throw new Error(`${name} must be an integer >= ${minimum}`);
  return value;
}

// Node clamps invalid and overflowing timer delays to 1 ms, which can flood GitHub.
function duration(name: string, fallback: number, unitMs = 60_000, allowZero = false): number {
  const raw = env(name, String(fallback));
  const value = Number(raw);
  const ms = value * unitMs;
  if (!raw.trim() || !Number.isFinite(ms) || ms > 2_147_483_647 || (ms < 1 && !(allowZero && ms === 0)))
    throw new Error(`${name} must yield a timer between ${allowZero ? 0 : 1} and 2147483647 ms`);
  return value;
}

const repository = env("NONA_REPO");
if (!repoEnv) throw new Error("NONA_REPO must be owner/name");
export const isNona = isNonaTarget(repository);
const nonaProfile = "repos/40oleg__nona.env";
// Both Nona names share commit identity and release policy. Never copy credentials.
const sharedProfile = isNona && repoEnv !== nonaProfile && existsSync(nonaProfile);
if (sharedProfile) {
  const defaults = parseEnv(readFileSync(nonaProfile, "utf8"));
  for (const key of ["NONA_GIT_AUTHOR", "NONA_CLAIM_LABEL", "NONA_RELEASE_ENFORCEMENT_FLOOR", "NONA_RELEASE_WORKFLOW",
    "NONA_RELEASE_REQUIRED_ASSETS", "NONA_RELEASE_ISSUE_LABELS"]) {
    if (defaults[key] !== undefined) process.env[key] ??= defaults[key];
  }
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

const workAhead = count("NONA_WORK_AHEAD", 0, 0);
if (!isNona && workAhead > 0) throw new Error("NONA_WORK_AHEAD must be 0 outside Nona");
let resumeLocal: unknown;
try { resumeLocal = JSON.parse(process.env.NONA_RESUME_LOCAL ?? "{}"); }
catch { throw new Error("NONA_RESUME_LOCAL must be a JSON object mapping issue numbers to exact commit SHAs"); }
if (!resumeLocal || typeof resumeLocal !== "object" || Array.isArray(resumeLocal) ||
    !Object.entries(resumeLocal).every(([issue, head]) => /^[1-9]\d*$/.test(issue) &&
      Number.isSafeInteger(Number(issue)) && typeof head === "string" && /^[a-f0-9]{40}$/.test(head)))
  throw new Error("NONA_RESUME_LOCAL requires positive issue numbers and exact lowercase commit SHAs");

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
if (releaseTypes.length > 1 || (isNona && releaseTypes.length !== 1))
  throw new Error("NONA_RELEASE_ISSUE_LABELS must select exactly one issue type for Nona and never contradictory types");

export const config = {
  /** Codex reuses its saved CLI login; the Claude transport remains the default. */
  provider: provider as "claude" | "codex",
  codexBin: env("NONA_CODEX_BIN", "codex"),
  codexArgs: codexArgs as string[],
  codexConfig: codexConfig as string[],
  /** Target repository, "owner/name". */
  repo: repository,
  /** Issues with this label are candidates for the harness. */
  label: env("NONA_LABEL", "nona-agent"),
  /** Base branch PRs are opened against. Empty = repo default branch. */
  baseBranch: process.env.NONA_BASE_BRANCH ?? "",
  /** Seconds between polls of the issue list. */
  pollIntervalSec: duration("NONA_POLL_INTERVAL", 60, 1000),
  /** How many agents may run at the same time. */
  maxParallel: count("NONA_MAX_PARALLEL", 1),
  /** One shared Windows affinity mask for the Nona controller and its descendants. */
  cpuAffinityMask: isNona ? count("NONA_CPU_AFFINITY_MASK", 3) : undefined,
  /** Hard cap on agent turns per issue. */
  maxTurns: count("NONA_MAX_TURNS", 200),
  /** Max subtasks the planner may split an issue into. */
  maxSubtasks: count("NONA_MAX_SUBTASKS", 6),
  /** Which issues get a reviewer: complex (default) | all | none. */
  review: choice("NONA_REVIEW", "complex", ["complex", "all", "none"]),
  /** Review → fix rounds before giving up and opening a draft PR. */
  reviewRounds: count("NONA_REVIEW_ROUNDS", 2, 0),
  /** Explicit operator approval to re-use a retained clean local workspace at an exact commit. */
  resumeLocal: resumeLocal as Record<string, string>,
  /** A single agent run is aborted after this many minutes. */
  agentTimeoutMin: duration("NONA_AGENT_TIMEOUT", 90),
  /** Status line every N seconds. */
  heartbeatSec: duration("NONA_HEARTBEAT", 60, 1000),
  /** Read-only local web monitor. Port 0 lets the OS select an unused port. */
  dashboard: flag("NONA_DASHBOARD", true),
  dashboardPort: count("NONA_DASHBOARD_PORT", 8765, 0),
  /** Warn when an agent has produced no events for this many minutes. */
  stallWarnMin: duration("NONA_STALL_WARN", 5),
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
  testPolicy: choice("NONA_TEST_POLICY", "targeted", ["targeted", "full"]),
  /** Max parallel test processes agents may use (e.g. node --test --test-concurrency). */
  testConcurrency: count("NONA_TEST_CONCURRENCY", isNona ? 1 : 2),
  /** OS priority of the harness and everything it spawns: low | below_normal | normal. */
  priority: choice("NONA_PRIORITY", "below_normal", ["low", "below_normal", "normal"]),
  /** Every N minutes the status comment on each in-progress issue is refreshed on GitHub. */
  ghHeartbeatMin: duration("NONA_GH_HEARTBEAT", 30),
  /** Legacy observation setting. Recovery of an existing claim requires operator verification. */
  staleMin: Number(env("NONA_STALE_AFTER", "75")),
  /** Merge the harness's own PRs once CI is green (draft PRs are never merged). */
  autoMerge: flag("NONA_AUTO_MERGE", true),
  /** Release PR → tag → verify published release/workflow/assets → close milestone. */
  autoRelease: flag("NONA_AUTO_RELEASE", true),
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
  mergeMethod: choice("NONA_MERGE_METHOD", "squash", ["squash", "merge", "rebase"]),
  /** How many times an agent may try to fix failing CI on a PR before giving up; 0 = never give up. */
  ciFixAttempts: count("NONA_CI_FIX_ATTEMPTS", 0, 0),
  /** Legacy setting name: grace after pushes while checks may still describe the old head. Never permits merging without CI. */
  noCiWaitMin: duration("NONA_NO_CI_WAIT", 10, 60_000, true),
  /**
   * Extra label the target repo uses to claim issues (e.g. "blocked" when its AGENTS.md says so).
   * Added on claim, removed when done/released; issues carrying it are never taken.
   */
  claimLabel: process.env.NONA_CLAIM_LABEL ?? "",
  /** Commit author/committer for every commit (harness and agents): "Name <email>". */
  gitAuthor: process.env.NONA_GIT_AUTHOR?.trim() || (isNona ? "helgus <oleg.merkulov701@gmail.com>" : "nona <nona@localhost.invalid>"),
  /** Let agents add their Co-Authored-By / session trailers to commits and PRs. */
  agentAttribution: flag("NONA_AGENT_ATTRIBUTION", false),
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
  adoptVersionIssues: flag("NONA_ADOPT_VERSION_ISSUES", !isNona),
  /** Deprecated compatibility setting: claimed blockers now stay in their milestone regardless of age. */
  foreignStaleHours: Number(env("NONA_FOREIGN_STALE_HOURS", "12")),
  /** Opt-in number of following open milestones whose ready implementation may use idle slots. */
  workAhead,
  /** A failed issue of the current version blocks the release: it is retried this many times. */
  versionRetries: count("NONA_VERSION_RETRIES", 3, 0),
  /** Max issues per version (milestone), not counting its release issue. */
  versionSize: count("NONA_VERSION_SIZE", 6),
  /** When a step runs out of turns or time, its partial work is kept and a new agent continues it this many times. */
  stepContinuations: count("NONA_STEP_CONTINUATIONS", 2, 0),
  /** Pause after a network failure (GitHub / API unreachable), minutes. */
  networkPauseMin: duration("NONA_NETWORK_PAUSE", 5, 60_000, true),
  /** Windows: keep the computer from sleeping on idle while the harness runs. */
  preventSleep: flag("NONA_PREVENT_SLEEP", true),
  /** Claude Code CLI used in subscription mode. */
  claudeBin: env("NONA_CLAUDE_BIN", "claude"),
  /** Pause after hitting a subscription limit when the reset time is unknown. */
  rateLimitPauseMin: duration("NONA_RATE_LIMIT_PAUSE", 30, 60_000, true),
  repoEnvFile: existsSync(repoEnv) ? repoEnv : sharedProfile ? nonaProfile : "",
};

if (!Number.isInteger(config.dashboardPort) || config.dashboardPort < 0 || config.dashboardPort > 65535)
  throw new Error("NONA_DASHBOARD_PORT must be an integer from 0 to 65535");

if (isNona) {
  if (config.adoptVersionIssues) throw new Error("NONA_ADOPT_VERSION_ISSUES must be false for Nona");
  if (!Number.isInteger(config.maxParallel) || config.maxParallel < 1 || config.maxParallel > 10)
    throw new Error("NONA_MAX_PARALLEL must be an integer from 1 to 10 for Nona");
  if (config.testPolicy !== "targeted") throw new Error("NONA_TEST_POLICY must be targeted for Nona");
  if (config.testConcurrency !== 1) throw new Error("NONA_TEST_CONCURRENCY must be 1 for Nona");
  if (config.priority !== "below_normal") throw new Error("NONA_PRIORITY must be below_normal for Nona");
}

/** A missing directory can still be beneath an existing junction or symlink. */
export function assertWorkDirectory(path: string): void {
  let parent = resolve(path);
  for (;;) {
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (entry) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || relative(parent, realpathSync.native(parent)))
        throw new Error(`Refusing redirected work directory: ${parent}`);
      return;
    }
    const next = dirname(parent);
    if (next === parent) throw new Error(`Cannot verify work directory: ${path}`);
    parent = next;
  }
}

export function assertNoOperatorHold(): void {
  const checkoutState = fileURLToPath(new URL("../.nona", import.meta.url));
  for (const directory of new Set([checkoutState, resolve(".nona"), config.workDir])) {
    assertWorkDirectory(directory);
    const hold = resolve(directory, "operator-hold.json");
    if (lstatSync(hold, { throwIfNoEntry: false })) throw new Error(`Controller startup held by ${hold}`);
  }
  assertWorkDirectory(resolve(config.workDir, "logs"));
}

// Commit identity for everything we spawn (git, agents): env vars beat any git config.
{
  const m = /^\s*(.+?)\s*<([^>]+)>\s*$/.exec(config.gitAuthor);
  if (!m) throw new Error(`NONA_GIT_AUTHOR must look like "Name <email>", got "${config.gitAuthor}"`);
  const [, name, email] = m;
  if (email.trim().toLowerCase() === "nona@users.noreply.github.com")
    throw new Error("NONA_GIT_AUTHOR must not attribute commits to the unrelated GitHub account @nona");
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

if (config.claimLabel && [config.label, ...Object.values(labels)].some(name => name.toLowerCase() === config.claimLabel.toLowerCase()))
  throw new Error("NONA_CLAIM_LABEL must be distinct from the queue and status labels");
