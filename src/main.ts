import { lowerPriority, preventSleep } from "./resources.js";
import { setTimeout as sleep } from "node:timers/promises";
import { NETWORK_TEXT, type AuthMode } from "./agent.js";
import { AgentCleanupError } from "./agent-process.js";
import { assertNoOperatorHold, config } from "./config.js";
import { baseHead, commitsAhead, createWorkspace, diffStat, ensureClone, removeWorkspace, workspaceClean, workspaceHead, type Workspace } from "./git.js";
import * as gh from "./github.js";
import { activity, fmtDuration, forIssue, log, logDir, setPhase } from "./log.js";
import { MODEL } from "./models.js";
import { OrdinaryClaim } from "./ordinary.js";
import { runPipeline, StopError } from "./pipeline.js";
import { publishPR } from "./publication.js";
import { currentVersion, ensureMilestone, tendCurrentVersion, maintainPRs, manageReleases, releaseGate, type JobCtx, type Job } from "./release.js";

const once = process.argv.includes("--once");
const running = new Map<number, Promise<void>>();
const maintenanceHeartbeats = new Map<number, Job["heartbeat"]>();
const ordinaryClaims = new Map<number, OrdinaryClaim>();
/** Uncertain setup is a coordinator hold, never a stale worker to release next poll. */
const setupHolds = new Set<number>();
const shutdown = new AbortController();

let mode: AuthMode =
  config.provider === "codex" ? "codex" :
  config.auth === "subscription" || (config.auth === "auto" && !process.env.ANTHROPIC_API_KEY)
    ? "subscription"
    : "api";
/** No new agents are started before this time (ms since epoch). */
let pausedUntil = 0;
let nextPollAt = 0;
let lastPoll = "not yet";
let totalCost = 0;
let doneCount = 0;
let failedCount = 0;

function onBilling(): void {
  if (mode !== "api") return;
  mode = "subscription";
  log("warn", "nona", "API credits exhausted → switching to subscription (claude CLI login)");
}

function onNetwork(): void {
  const until = Date.now() + config.networkPauseMin * 60_000;
  if (until > pausedUntil) {
    pausedUntil = until;
    log("warn", "nona", `network problem (GitHub / API unreachable) → no new work until ${new Date(until).toLocaleTimeString()}`);
  }
}

const isNetwork = (e: any) => (e instanceof StopError && e.stop === "network") || NETWORK_TEXT.test(String(e?.message ?? e));

function onRateLimit(resetsAt?: number): void {
  const until = resetsAt ?? Date.now() + config.rateLimitPauseMin * 60_000;
  if (until > pausedUntil) {
    pausedUntil = until;
    log("warn", "nona", `usage limit hit → no new issues until ${new Date(until).toLocaleString()}`);
  }
}

function stopForUnverifiedAgent(issue: number, message: string) {
  setupHolds.add(issue);
  failedCount++;
  log("error", "nona", `${message}; controller stopping with claim held; verify the process tree before restarting`, issue);
  process.exitCode = 1;
  shutdown.abort();
}

async function handle(issue: gh.Issue, base: string): Promise<void> {
  const ilog = forIssue(issue.number);
  const started = Date.now();
  const startedIn = mode;
  const claim = new OrdinaryClaim(issue, currentVersion);
  setPhase(issue.number, "setup");
  ilog.info(`start (${startedIn}): ${issue.title}`);
  let ws: Workspace | undefined;
  let claimed = false;
  let finishing = false;
  let cleanup: { head: string; verify: () => Promise<void> } | undefined;
  const guard = async () => {
    await claim.assertOwned();
    shutdown.signal.throwIfAborted();
  };
  try {
    // Refusal or partial preparation must not create a working/blocked claim. In
    // particular, retained work is never removed just to make a queued issue runnable.
    if (shutdown.signal.aborted) throw new Error("stopped before workspace preparation");
    ws = await createWorkspace(issue.number, base);
    issue = await claim.acquire(shutdown.signal);
    claimed = true;
    ordinaryClaims.set(issue.number, claim);
    await guard();
    if (ws.resumed) ilog.info(`found pushed work on ${ws.branch} from an earlier run`);
    const out = await runPipeline(issue, ws, startedIn, shutdown.signal, ilog, guard);
    setPhase(issue.number, "publish");
    await guard();
    const noCommits = await commitsAhead(ws) === 0;
    let head = await workspaceHead(ws);
    if (out.reviewedHead !== undefined && head !== out.reviewedHead)
      throw new Error("Workspace HEAD changed after review; work retained.");
    const remote = noCommits ? base : ws.branch;
    const verify = async () => {
      if (noCommits && !await workspaceClean(ws!)) throw new Error("Uncommitted workspace changes prevent verified closure");
      if (await baseHead(remote) !== head || await workspaceHead(ws!) !== head)
        throw new Error(`Workspace head does not match the live ${remote} head; workspace retained`);
      shutdown.signal.throwIfAborted();
    };
    if (noCommits) {
      if (!out.noChangesNeeded || out.draft) throw new Error("No approved, verified no-change outcome.");
      await verify();
      finishing = true;
      await claim.finish("done", out.body, verify, { verifiedHead: head, base });
      ilog.info("✔ verified, no changes needed → issue closed");
    } else {
      ilog.info(`diff:\n${await diffStat(ws)}`);
      const { url: prUrl, head: publishedHead } = await publishPR(issue, ws, base, out, ilog, guard);
      head = publishedHead;
      await verify();
      finishing = true;
      await claim.finish("done", `PR: ${prUrl}`, verify);
      ilog.info(`✔ ${out.draft ? "draft " : ""}PR ${prUrl}`);
    }
    cleanup = { head, verify };
    doneCount++;
  } catch (e: any) {
    if (e instanceof AgentCleanupError) {
      stopForUnverifiedAgent(issue.number, `${e.message}; workspace retained at ${ws?.dir}`);
    } else if (!claimed) {
      // A failed claim call may have delivered some mutations. Without verified
      // ownership, neither generic terminal helpers nor workspace deletion are safe.
      failedCount++;
      setupHolds.add(issue.number);
      ilog.warn(`setup held: ${e.message}; worker startup unverified; no terminal/label cleanup attempted${ws ? `; uncertain workspace retained at ${ws.dir}` : ""}; coordinator intervention required`);
    } else {
      setupHolds.add(issue.number);
      let state: "released" | "failed" = "released";
      if (shutdown.signal.aborted) ilog.warn("stopped by shutdown");
      else if (e instanceof StopError && e.stop === "billing" && startedIn === "api" && config.auth === "auto") onBilling();
      else if (isNetwork(e)) onNetwork();
      else if (e instanceof StopError && e.stop === "rate_limit") onRateLimit(e.resetsAt);
      else { failedCount++; state = "failed"; }
      const note = `${e.message}; workspace retained at ${ws!.dir}; coordinator must explicitly preserve/resume it`;
      ilog.warn(note);
      if (!finishing) await claim.finish(state, note)
        .catch(error => ilog.warn(`ownership/terminal delivery unverified; claim held: ${error.message}`));
    }
  } finally {
    const a = activity.get(issue.number);
    totalCost += a?.costUsd ?? 0;
    ilog.info(`finished in ${fmtDuration(Date.now() - started)}, ${startedIn === "codex" ? "cost unreported" : "cost $" + (a?.costUsd ?? 0).toFixed(2)}`);
    activity.delete(issue.number);
    ordinaryClaims.delete(issue.number);
    if (ws && cleanup) {
      const { head, verify } = cleanup;
      await removeWorkspace(ws, head, async () => { await verify(); await claim.assertReleased(); shutdown.signal.throwIfAborted(); })
        .catch(error => { setupHolds.add(issue.number); ilog.warn(`workspace retained at ${ws!.dir}: ${error.message}`); });
    }
  }
}

const jobCtx = (base: string): JobCtx => ({ base, mode: () => mode, signal: shutdown.signal });

/** All PR maintenance, including API-only updates, owns a slot and its own status lifecycle. */
function startJob(job: Job): void {
  const ilog = forIssue(job.issue);
  const started = Date.now();
  maintenanceHeartbeats.set(job.issue, job.heartbeat);
  setPhase(job.issue, job.kind); // API-only jobs also have heartbeat activity during acquisition/pending
  const p = job.run()
    .catch(async (e: any) => {
      if (e instanceof AgentCleanupError) stopForUnverifiedAgent(job.issue, e.message);
      else if (e instanceof StopError && e.stop === "billing" && mode === "api" && config.auth === "auto") onBilling();
      else if (e instanceof StopError && e.stop === "rate_limit") onRateLimit(e.resetsAt);
      else if (isNetwork(e)) onNetwork();
      else if (!shutdown.signal.aborted) ilog.error(`${job.kind} failed: ${e.message}`);
    })
    .finally(() => {
      const a = activity.get(job.issue);
      totalCost += a?.costUsd ?? 0;
      ilog.info(`${job.kind} finished in ${fmtDuration(Date.now() - started)}, ${mode === "codex" ? "cost unreported" : "cost $" + (a?.costUsd ?? 0).toFixed(2)}`);
      activity.delete(job.issue);
      maintenanceHeartbeats.delete(job.issue);
      running.delete(job.issue);
    });
  running.set(job.issue, p);
}

const skipped = new Set<string>();
function skipOnce(key: string, fn: () => void): void {
  if (!skipped.has(key)) {
    skipped.add(key);
    fn();
  }
}

async function tick(base: string): Promise<void> {
  if (Date.now() < pausedUntil) {
    lastPoll = `paused until ${new Date(pausedUntil).toLocaleTimeString()}`;
    return;
  }
  await recoverStale(await currentVersion()).catch((e) => log("warn", "poll", `stale check failed: ${e.message}`));
  const jobs = await maintainPRs((n) => running.has(n), jobCtx(base)).catch((e) => {
    log("warn", "maintenance", `PR check failed: ${e.message}`);
    return [];
  });
  if (shutdown.signal.aborted) return;
  for (const job of jobs.slice(0, Math.max(0, config.maxParallel - running.size))) startJob(job);
  if (config.autoRelease) await manageReleases(base).catch((e) => log("warn", "release", `release check failed: ${e.message}`));
  // queue scan runs even when all slots are busy, so versions are assigned as soon as issues appear
  const free = config.maxParallel - running.size;
  const issues: gh.Issue[] = [];
  let current = await currentVersion();
  if (current) await tendCurrentVersion(current).catch((e) => log("warn", "versions", `tending ${current} failed: ${e.message}`));
  for (const i of await gh.listFreeIssues()) {
    if (running.has(i.number) || setupHolds.has(i.number)) continue;
    // only work given by trusted users (author, or a trusted "/nona approve" comment)
    const auth = await gh.isAuthorized(i).catch((e) => ({ ok: false, why: e.message }));
    if (!auth.ok) {
      skipOnce(`auth-${i.number}`, () => log("warn", "poll", `#${i.number} skipped: ${auth.why} (a trusted user can comment "${config.approveCommand}")`, i.number));
      continue;
    }
    // every queued issue gets its version up front, so the release plan is visible on GitHub
    if (!i.milestone) await ensureMilestone(i, forIssue(i.number)).catch((e) => log("warn", "versions", `#${i.number}: ${e.message}`));
    // A newly assigned issue may create the first milestone. Re-read authoritative state;
    // never infer the current version from whichever queued issue happens to appear first.
    if (!current) current = await currentVersion();
    const title = i.milestone?.title ?? "";
    if (!current || title !== current) {
      skipOnce(`ver-${i.number}-${current}`, () => log("info", "poll", `#${i.number} waits: it is for ${title || "no version"}, current version is ${current}`, i.number));
      continue;
    }
    // A release waits until every other issue of its version is closed.
    if (!(await releaseGate(i, forIssue(i.number)).catch(() => false))) continue;
    issues.push(i);
  }
  issues.sort((a, b) => a.number - b.number);
  lastPoll = free > 0 ? `${issues.length} free issue(s)` : `all slots busy, ${issues.length} waiting`;
  if (free <= 0 || shutdown.signal.aborted) return;
  if (issues.length) log("info", "poll", `${issues.length} free issue(s), taking ${Math.min(free, issues.length)}`);
  for (const issue of issues.slice(0, free)) {
    const job = handle(issue, base)
      .catch((e) => log("error", `#${issue.number}`, `crashed: ${e.stack ?? e.message}`, issue.number))
      .finally(() => running.delete(issue.number));
    running.set(issue.number, job);
  }
}

/** One status line every NONA_HEARTBEAT seconds, plus a warning for agents that went quiet. */
function heartbeat(): void {
  const now = Date.now();
  const head =
    `♥ mode=${mode} running=${running.size}/${config.maxParallel} done=${doneCount} failed=${failedCount} ` +
    `${mode === "codex" ? "cost=unreported" : "spent=$" + totalCost.toFixed(2)} | last poll: ${lastPoll}` +
    (running.size < config.maxParallel && nextPollAt > now ? `, next in ${fmtDuration(nextPollAt - now)}` : "");
  log("info", "status", head);
  for (const a of activity.values()) {
    const quiet = now - a.lastEventAt;
    const line =
      `  #${a.issue} ${a.phase} [${a.model}] ${fmtDuration(now - a.phaseStartedAt)} in phase, ` +
      `${fmtDuration(now - a.startedAt)} total, ${mode === "codex" ? "cost=unreported" : "$" + a.costUsd.toFixed(2)} | last: ${a.lastEvent} (${fmtDuration(quiet)} ago)`;
    log("info", "status", line);
    if (quiet > config.stallWarnMin * 60_000) {
      log("warn", "status", `#${a.issue} no agent events for ${fmtDuration(quiet)} — may be stuck (timeout at ${config.agentTimeoutMin}m)`, a.issue);
    }
  }
}

/**
 * Observe pre-existing claims without changing them. Status age, host and PID cannot prove
 * ownership; recovery requires explicit operator ownership verification outside this poll.
 */
async function recoverStale(current: string | undefined): Promise<void> {
  if (!current) return;
  for (const issue of await gh.listWip()) {
    if (running.has(issue.number) || setupHolds.has(issue.number)) continue;
    if (issue.milestone?.title !== current) continue;
    skipOnce(`claim-review-${issue.number}`, () =>
      log("warn", "nona", `#${issue.number} is already wip; claim preserved; explicit operator ownership verification required before recovery`, issue.number));
  }
}

/** Refresh the status comment of every issue this harness is working on. */
async function githubHeartbeat(): Promise<void> {
  for (const a of activity.values()) {
    const maintenance = maintenanceHeartbeats.get(a.issue);
    const ordinary = ordinaryClaims.get(a.issue);
    if (!maintenance && !ordinary) continue;
    const phase = `${a.phase} [${a.model}], last activity ${fmtDuration(Date.now() - a.lastEventAt)} ago`;
    await (maintenance ? maintenance(phase) : ordinary!.heartbeat(phase))
      .catch((e) => log("warn", `#${a.issue}`, `status update failed: ${e.message}`, a.issue));
  }
}

async function main(): Promise<void> {
  log("info", "nona", `repo=${config.repo} label=${config.label} parallel=${config.maxParallel} provider=${config.provider} auth=${config.auth} mode=${mode} review=${config.review}`);
  log("info", "nona", `resources: priority=${config.priority} tests=${config.testPolicy} test-concurrency=${config.testConcurrency}`);
  log("info", "nona", `github status: every ${config.ghHeartbeatMin} min; pre-existing wip claims are observed only; recovery requires explicit operator ownership verification`);
  log("info", "nona", `commits as ${process.env.GIT_AUTHOR_NAME} <${process.env.GIT_AUTHOR_EMAIL}>${config.claimLabel ? `, claim label "${config.claimLabel}"` : ""}${config.repoEnvFile ? ` (repo settings: ${config.repoEnvFile})` : ""}`);
  log("info", "nona", `trusted: ${[...(await gh.trustedUsers())].join(", ")} (others need a "${config.approveCommand}" comment from them)`);
  log("info", "nona", `auto-merge=${config.autoMerge} (${config.mergeMethod}, CI fix attempts ${config.ciFixAttempts > 0 ? config.ciFixAttempts : "until green"}) auto-release=${config.autoRelease}`);
  log("info", "nona", `models: ${Object.entries(MODEL).map(([t, m]) => `${t}=${m}`).join(" ")}`);
  log("info", "nona", `logs: ${logDir} (nona.log + issue-N.log) — follow with: npm run logs [issue]`);
  await gh.ensureLabels();
  await ensureClone();
  const base = config.baseBranch || (await gh.defaultBranch());
  log("info", "nona", `base branch: ${base}`);

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      log("warn", "nona", `${sig}: stopping ${running.size} agent(s)…`);
      shutdown.abort();
    });
  }
  const hb = setInterval(heartbeat, config.heartbeatSec * 1000);
  const ghHb = setInterval(() => void githubHeartbeat(), config.ghHeartbeatMin * 60_000);

  while (!shutdown.signal.aborted) {
    try {
      await tick(base);
    } catch (e: any) {
      if (!shutdown.signal.aborted) log("error", "poll", `failed: ${e.message}`);
    }
    if (once) break;
    nextPollAt = Date.now() + config.pollIntervalSec * 1000;
    await sleep(config.pollIntervalSec * 1000, undefined, { signal: shutdown.signal }).catch(() => {});
  }

  await Promise.allSettled(running.values());
  clearInterval(hb);
  clearInterval(ghHb);
  log("info", "nona", `bye — done=${doneCount} failed=${failedCount} ${mode === "codex" ? "cost=unreported" : "spent=$" + totalCost.toFixed(2)}`);
}

// Anything that escapes the normal flow still ends up in the log file.
assertNoOperatorHold();
lowerPriority();
const stopPreventingSleep = preventSleep();
process.on("uncaughtException", (e) => log("error", "nona", `uncaught: ${e.stack ?? e}`));
process.on("unhandledRejection", (e: any) => log("error", "nona", `unhandled rejection: ${e?.stack ?? e}`));

main().finally(() => stopPreventingSleep?.()).catch((e) => {
  log("error", "nona", e.stack ?? String(e));
  process.exitCode = 1;
});
