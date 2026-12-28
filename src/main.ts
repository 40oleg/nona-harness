import { lowerPriority, preventSleep } from "./resources.js";
import { setTimeout as sleep } from "node:timers/promises";
import { NETWORK_TEXT, type AuthMode } from "./agent.js";
import { AgentCleanupError } from "./agent-process.js";
import { assertNoOperatorHold, config, isNona } from "./config.js";
import { Dashboard } from "./dashboard.js";
import { standaloneWorkers } from "./local-activity.js";
import { advanceCapacity, metrics, releaseMemo } from "./throughput.js";
import { dashboardReleaseEvidence } from "./dashboard-release.js";
import { baseHead, commitsAhead, createWorkspace, diffStat, ensureClone, removeWorkspace, workspaceClean, workspaceHead, type Workspace } from "./git.js";
import * as gh from "./github.js";
import { activity, fmtDuration, forIssue, log, logDir, setPhase } from "./log.js";
import { MODEL, MODEL_ROUTING } from "./models.js";
import { OrdinaryClaim } from "./ordinary.js";
import { runPipeline, StopError } from "./pipeline.js";
import { publishPR } from "./publication.js";
import { currentVersion, workAheadVersions, dashboardReleaseScopes, isReleaseIssue, ensureMilestone, tendCurrentVersion, maintainPRs, manageReleases, releaseGate, type JobCtx, type Job } from "./release.js";

const once = process.argv.includes("--once");
const running = new Map<number, Promise<void>>();
const heartbeats = new Map<number, Job["heartbeat"]>();

/** A slow GitHub request must not queue repeated updates or delay other workers. */
function registerHeartbeat(issue: number, send: Job["heartbeat"]) {
  let busy = false;
  heartbeats.set(issue, async phase => {
    if (busy) return;
    busy = true;
    try { await send(phase); }
    catch (error: any) { log("warn", `#${issue}`, `status update failed: ${error.message}`, issue); }
    finally { busy = false; }
  });
}
/** Uncertain setup is a coordinator hold, never a stale worker to release next poll. */
const setupHolds = new Set<number>();
const deferredAhead = new Set<number>();
const workerVersion = releaseMemo();
const throughput = metrics();
let lastPollMs = 0;
const shutdown = new AbortController();

let mode: AuthMode =
  config.provider === "codex" ? "codex" :
  config.auth === "subscription" || (config.auth === "auto" && !process.env.ANTHROPIC_API_KEY)
    ? "subscription"
    : "api";
/** No new agents are started before this time (ms since epoch). */
let pausedUntil = 0;
let githubUntil = 0;
let githubEstimate = false;
const dispatchAfter = () => Math.max(pausedUntil, githubUntil);
let nextPollAt = 0;
let lastPoll = "not yet";
let totalCost = 0;
let doneCount = 0;
let failedCount = 0;
let dashboard: Dashboard | undefined;
let initialized = false;
let pollFailed = false;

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

/** Pause new work, but never replay an uncertain GitHub write. */
function pauseForTransport(e: any): boolean {
  const message = String(e?.message ?? e);
  if (e instanceof StopError && e.stop === "rate_limit") onRateLimit(e.resetsAt);
  else if (/API rate limit exceeded/i.test(message) && !/secondary rate limit/i.test(message)) onGitHubLimit(e?.githubResetAt);
  else if (/\bHTTP 429\b|secondary rate limit/i.test(message)) onRateLimit();
  else if ((e instanceof StopError && e.stop === "network") || NETWORK_TEXT.test(message) || /\bHTTP 5\d\d\b/i.test(message)) onNetwork();
  else return false;
  return true;
}

function pollFailure(scope: string, action: string, error: any, issue?: number): void {
  pollFailed = true;
  log("warn", scope, `${action}: ${error.message}`, issue);
  pauseForTransport(error);
}

// A later identity read can replace an estimated primary reset, but never
// shorten a separate provider, network or secondary rate-limit hold.
function onGitHubLimit(reset?: number): void {
  const now = Date.now();
  const exact = typeof reset === "number" && reset > now && reset <= now + 3_601_000;
  if (!exact && githubUntil > now) return;
  const until = exact ? reset : now + config.rateLimitPauseMin * 60_000;
  if (githubEstimate || until > githubUntil) {
    githubUntil = until;
    githubEstimate = !exact;
    log("warn", "nona", `GitHub API limit → dispatch paused until ${new Date(until).toLocaleString()}`);
  }
}

function onRateLimit(resetsAt?: number): void {
  const until = resetsAt && Number.isFinite(resetsAt) && resetsAt > Date.now()
    ? resetsAt : Date.now() + config.rateLimitPauseMin * 60_000;
  if (until > pausedUntil) {
    pausedUntil = until;
    log("warn", "nona", `usage limit hit → no new issues until ${new Date(until).toLocaleString()}`);
  }
}

function stopForUnverifiedAgent(issue: number, message: string) {
  setupHolds.add(issue);
  dashboard?.observe("issue", issue, "blocked", "Worker cleanup unverified; controller stopped with claim held");
  failedCount++;
  log("error", "nona", `${message}; controller stopping with claim held; verify the process tree before restarting`, issue);
  process.exitCode = 1;
  shutdown.abort();
}

async function handle(issue: gh.Issue, base: string, approval?: gh.Approval, ahead = false): Promise<void> {
  const ilog = forIssue(issue.number);
  const started = Date.now();
  const startedIn = mode;
  let firstStart = 0, agentMs = 0;
  let outcome: "published" | "failed" | "other" = "failed";
  let closing = false;
  const claim = new OrdinaryClaim(issue, async () => {
    const live = isNona && !closing && !isReleaseIssue(issue)
      ? await workerVersion(() => currentVersion()) : await currentVersion();
    const requested = issue.milestone?.title;
    if (live === requested) return live;
    if (!closing && ahead && requested && !isReleaseIssue(issue) && (await workAheadVersions(live)).includes(requested))
      return requested;
    return undefined;
  }, approval, until => {
    onGitHubLimit(until);
    ilog.warn(`GitHub API limit. Will recheck ownership at ${new Date(until).toISOString()}`);
  });
  const worker = new AbortController();
  const stop = () => worker.abort(shutdown.signal.reason);
  shutdown.signal.addEventListener("abort", stop, { once: true });
  setPhase(issue.number, "setup");
  ilog.info(`start (${startedIn}): ${issue.title}`);
  let ws: Workspace | undefined;
  let claimed = false;
  let finishing = false;
  let cleanup: { head: string; verify: () => Promise<void> } | undefined;
  const guard = async () => {
    await claim.assertOwned();
    worker.signal.throwIfAborted();
  };
  try {
    // Refusal or partial preparation must not create a working/blocked claim. In
    // particular, retained work is never removed just to make a queued issue runnable.
    if (shutdown.signal.aborted) throw new Error("stopped before workspace preparation");
    ws = await createWorkspace(issue.number, base);
    issue = await claim.acquire(worker.signal);
    claimed = true;
    registerHeartbeat(issue.number, async phase => {
      try { await claim.heartbeat(phase); }
      catch (error) {
        worker.abort(error);
        throw error;
      }
    });
    await guard();
    if (ws.resumed) ilog.info(`found prior work on ${ws.branch} from an earlier run`);
    const out = await runPipeline(issue, ws, startedIn, worker.signal, ilog, guard, ahead, (ms, start) => {
      firstStart ||= start;
      agentMs += ms;
    });
    const evidenceOnly = isNona && out.draft && !!out.hostedEvidence && !!out.reviewedHead;
    if ((isNona || ahead) && out.draft && !evidenceOnly) throw new Error("Implementation requires approved review before opening or updating a PR" +
      (out.reviewFailure ? "\n\n" + out.reviewFailure : ""));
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
      if (ahead && (await currentVersion()) !== issue.milestone?.title) {
        await verify();
        finishing = true;
        await claim.finish("released", "Advance investigation found no changes on this base; verify again when the milestone becomes current.", verify);
        deferredAhead.add(issue.number);
        outcome = "other";
        dashboard?.observe("issue", issue.number, "waiting", "No-change result will be verified when this release becomes current");
        cleanup = { head, verify };
        return;
      }
      await verify();
      finishing = true;
      closing = true;
      await claim.finish("done", out.body, verify, { verifiedHead: head, base });
      outcome = "other";
      dashboard?.observe("issue", issue.number, "waiting", "Issue closed; awaiting GitHub inventory refresh");
      ilog.info("✔ verified, no changes needed → issue closed");
    } else {
      ilog.info(`diff:\n${await diffStat(ws)}`);
      const { url: prUrl, head: publishedHead } = await publishPR(issue, ws, base, out, ilog, guard);
      head = publishedHead;
      await verify();
      finishing = true;
      await claim.finish("done", evidenceOnly ?
        `PR: ${prUrl}. Hosted evidence and final review outstanding; automatic merge is held.\n${out.hostedEvidence}` : `PR: ${prUrl}`, verify);
      outcome = "published";
      dashboard?.observe("issue", issue.number, "waiting", "PR published; awaiting review, checks and merge");
      ilog.info(`✔ ${out.draft && !evidenceOnly ? "draft " : ""}PR ${prUrl}`);
    }
    cleanup = { head, verify };
    doneCount++;
  } catch (e: any) {
    if (e instanceof AgentCleanupError) {
      stopForUnverifiedAgent(issue.number, `${e.message}; workspace retained at ${ws?.dir}`);
    } else if (!ws && pauseForTransport(e)) {
      // No claim was attempted. The next preparation still refuses any retained worktree.
      ilog.warn(`setup deferred before claiming: ${e.message}; will retry after the pause`);
    } else if (!claimed) {
      // A failed claim call may have delivered some mutations. Without verified
      // ownership, neither generic terminal helpers nor workspace deletion are safe.
      pauseForTransport(e);
      failedCount++;
      setupHolds.add(issue.number);
      dashboard?.observe("issue", issue.number, "blocked", "Workspace or claim setup unverified; operator review required");
      ilog.warn(`setup held: ${e.message}; worker startup unverified; no terminal/label cleanup attempted${ws ? `; uncertain workspace retained at ${ws.dir}` : ""}; coordinator intervention required`);
    } else {
      setupHolds.add(issue.number);
      dashboard?.observe("issue", issue.number, "blocked", "Worker stopped before verified completion; retained workspace needs review");
      let state: "released" | "failed" = "released";
      if (shutdown.signal.aborted) ilog.warn("stopped by shutdown");
      else if (e instanceof StopError && e.stop === "billing" && startedIn === "api" && config.auth === "auto") onBilling();
      else if (!pauseForTransport(e)) { failedCount++; state = "failed"; }
      const note = `${e.message}; workspace retained at ${ws!.dir}; coordinator must explicitly preserve/resume it`;
      ilog.warn(note);
      if (!finishing) await claim.finish(state, note)
        .catch(error => ilog.warn(`ownership/terminal delivery unverified; claim held: ${error.message}`));
    }
  } finally {
    throughput.finish(Date.now() - started, (firstStart || Date.now()) - started, agentMs, outcome);
    const a = activity.get(issue.number);
    totalCost += a?.costUsd ?? 0;
    ilog.info(`finished in ${fmtDuration(Date.now() - started)}, ${startedIn === "codex" ? "cost unreported" : "cost $" + (a?.costUsd ?? 0).toFixed(2)}`);
    activity.delete(issue.number);
    heartbeats.delete(issue.number);
    shutdown.signal.removeEventListener("abort", stop);
    if (ws && cleanup) {
      const { head, verify } = cleanup;
      await removeWorkspace(ws, head, async () => { await verify(); await claim.assertReleased(); shutdown.signal.throwIfAborted(); },
        ahead || outcome === "published" ? path => ilog.info(`Preserved published workspace at ${path}`) : undefined)
        .catch(error => { setupHolds.add(issue.number); ilog.warn(`workspace retained at ${ws!.dir}: ${error.message}`); });
    }
  }
}

const jobCtx = (base: string): JobCtx => ({
  base, mode: () => mode, signal: shutdown.signal,
  observePR: (pr, issue, state, reason) => {
    if (!dashboard) return;
    const checks = pr.statusCheckRollup ?? [];
    const failed = checks.filter(gh.isFailed);
    if (issue === undefined && !pr.isCrossRepository && pr.headRepository?.nameWithOwner === config.repo) {
      const match = pr.headRefName.match(/^(?:nona\/)?issue-(\d+)(?:-|$)/);
      if (match) issue = Number(match[1]);
    }
    dashboard.observe("pr", pr.number, state, reason, {
      issue, total: checks.length,
      passed: checks.filter(c => String(c.conclusion ?? c.state ?? "").toUpperCase() === "SUCCESS").length,
      failed: failed.length, pending: checks.filter(gh.isPending).length,
      failedNames: failed.map(c => String(c.name ?? c.context ?? "Unnamed check")),
      neutral: checks.filter(c => ["SKIPPED", "NEUTRAL"].includes(String(c.conclusion ?? c.state ?? "").toUpperCase())).length,
      verified: gh.checksSucceeded(checks) && (!isNona || gh.integrationState(pr) === "verified"),
      draft: pr.isDraft,
    });
  },
});

/** All PR maintenance, including API-only updates, owns a slot and its own status lifecycle. */
function startJob(job: Job): void {
  const ilog = forIssue(job.issue);
  const started = Date.now();
  registerHeartbeat(job.issue, job.heartbeat);
  setPhase(job.issue, "acquiring claim");
  const p = job.run()
    .catch(async (e: any) => {
      if (e instanceof AgentCleanupError) stopForUnverifiedAgent(job.issue, e.message);
      else if (e instanceof StopError && e.stop === "billing" && mode === "api" && config.auth === "auto") onBilling();
      else if (!shutdown.signal.aborted && !pauseForTransport(e)) {
        failedCount++;
        ilog.error(`${job.kind} failed: ${e.message}`);
      }
    })
    .finally(() => {
      const a = activity.get(job.issue);
      totalCost += a?.costUsd ?? 0;
      ilog.info(`${job.kind} finished in ${fmtDuration(Date.now() - started)}, ${mode === "codex" ? "cost unreported" : "cost $" + (a?.costUsd ?? 0).toFixed(2)}`);
      activity.delete(job.issue);
      heartbeats.delete(job.issue);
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

async function authorize(i: gh.Issue) {
  const auth = await gh.isAuthorized(i).catch(e => pollFailure("poll", `#${i.number} authorization unavailable`, e, i.number));
  if (auth && auth.ok) return auth;
  dashboard?.observe("issue", i.number, "blocked", "Author or issue approval is not verified");
  if (auth) skipOnce(`auth-${i.number}`, () => log("warn", "poll", `#${i.number} skipped: ${auth.why} (a trusted user can comment "${config.approveCommand}")`, i.number));
}

async function tick(base: string): Promise<void> {
  const stopped = () => shutdown.signal.aborted || Date.now() < dispatchAfter();
  const observeCurrent = () => currentVersion((version, reason, scope) => dashboard?.current(version, reason, scope));
  let current = await observeCurrent();
  if (stopped()) return;
  await recoverStale(current).catch(e => pollFailure("poll", "stale check failed", e));
  if (stopped()) return;
  let pressure = false;
  const jobs = await maintainPRs(n => running.has(n), {
    ...jobCtx(base), onPressure: () => { pressure = true; },
  }, { current }).then(jobs => {
    dashboard?.maintenanceFinished(true);
    return jobs;
  }).catch(e => {
    pressure = true;
    dashboard?.maintenanceFinished(false);
    pollFailure("maintenance", "PR check failed", e);
    return [];
  });
  if (stopped()) return;
  for (const job of jobs) {
    if (running.size >= config.maxParallel) break;
    if (!job.ahead && !running.has(job.issue)) startJob(job);
  }
  if (config.autoRelease) await manageReleases(base).catch(e => pollFailure("release", "release check failed", e));
  if (stopped()) return;
  if (config.autoMerge || config.autoRelease || config.adoptVersionIssues) current = await observeCurrent();
  if (stopped()) return;
  if (current) await tendCurrentVersion(current).catch(e => pollFailure("versions", `tending ${current} failed`, e));
  if (stopped()) return;
  const inventory = await gh.listFreeIssues(current);
  const seen = new Set<number>();
  const capacity = config.maxParallel - running.size;
  let started = 0, waiting = 0;
  const launch = (issue: gh.Issue, ahead: boolean, approval?: gh.Approval) => {
    started++;
    const job = handle(issue, base, approval, ahead)
      .catch(e => log("error", `#${issue.number}`, `crashed: ${e.stack ?? e.message}`, issue.number))
      .finally(() => running.delete(issue.number));
    running.set(issue.number, job);
  };
  // Dispatch eligible current issues immediately. Resolve later milestones only
  // after current work and new milestone assignments have had first choice.
  const future: gh.Issue[] = [];
  for (const i of inventory.sort((a, b) => a.number - b.number)) {
    if (stopped()) return;
    if (running.has(i.number) || seen.has(i.number)) continue;
    seen.add(i.number);
    if (setupHolds.has(i.number)) {
      dashboard?.observe("issue", i.number, "blocked", "Retained workspace or ownership requires operator review");
      continue;
    }
    if (i.milestone && i.milestone.title !== current) {
      future.push(i);
      continue;
    }
    const auth = await authorize(i);
    if (!auth) continue;
    if (stopped()) return;
    if (!i.milestone) await ensureMilestone(i, forIssue(i.number)).catch(e => pollFailure("versions", `#${i.number} assignment failed`, e, i.number));
    if (stopped()) return;
    if (!current && i.milestone) current = await observeCurrent();
    if (!current || i.milestone?.title !== current) {
      future.push(i);
      continue;
    }
    let held = "Release prerequisites or metadata are not verified";
    if (!await releaseGate(i, forIssue(i.number), reason => { held = reason; }).catch(e => {
      pollFailure("poll", `#${i.number} release gate unavailable`, e, i.number);
      return false;
    })) {
      dashboard?.observe("issue", i.number, "blocked", held);
      continue;
    }
    if (stopped()) return;
    dashboard?.observe("issue", i.number, "queued", "Eligible; awaiting a worker slot");
    if (started >= capacity) { waiting++; continue; }
    launch(i, false, auth.approval);
  }
  if (stopped()) return;
  const aheadVersions: string[] = await workAheadVersions(current).catch(e => {
    pollFailure("versions", "advance work unavailable", e);
    return [];
  });
  dashboard?.workAhead(aheadVersions);
  if (stopped()) return;
  let spare = advanceCapacity(config.maxParallel, capacity - started, pressure && isNona);
  const repair = jobs.find(j => j.ahead && !running.has(j.issue) && !seen.has(j.issue));
  if (!pressure && spare && repair && aheadVersions.length) { startJob(repair); spare--; }
  future.sort((a, b) => aheadVersions.indexOf(a.milestone?.title ?? "") - aheadVersions.indexOf(b.milestone?.title ?? ""));
  for (const i of future) {
    if (stopped()) return;
    if (!current || !aheadVersions.includes(i.milestone?.title ?? "") || isReleaseIssue(i)) {
      dashboard?.observe("issue", i.number, "waiting", `Waiting for current release ${current ?? "to be determined"}`);
      skipOnce(`ver-${i.number}-${current}`, () => log("info", "poll", `#${i.number} waits: it is for ${i.milestone?.title ?? "no version"}, current version is ${current}`, i.number));
      continue;
    }
    if (deferredAhead.has(i.number)) {
      dashboard?.observe("issue", i.number, "waiting", "No-change result deferred until its version becomes current");
      continue;
    }
    const auth = await authorize(i);
    if (!auth) continue;
    if (stopped()) return;
    dashboard?.observe("issue", i.number, "queued", "Advance implementation; awaiting an idle worker slot");
    if (!spare) { waiting++; continue; }
    launch(i, true, auth.approval);
    spare--;
  }
  lastPoll = `version=${current ?? "none"} started=${started} waiting=${waiting} held=${setupHolds.size}`;
}

/** One status line every NONA_HEARTBEAT seconds, plus a warning for agents that went quiet. */
function heartbeat(): void {
  const now = Date.now();
  const head =
    `♥ mode=${mode} running=${running.size}/${config.maxParallel} done=${doneCount} failed=${failedCount} ` +
    `${mode === "codex" ? "cost=unreported" : "spent=$" + totalCost.toFixed(2)} | last poll: ${lastPoll}` +
    (now < dispatchAfter() ? `, dispatch paused until ${new Date(dispatchAfter()).toLocaleTimeString()}` : "") +
    (running.size < config.maxParallel && nextPollAt > now ? `, next in ${fmtDuration(nextPollAt - now)}` : "");
  log("info", "status", head);
  for (const a of activity.values()) {
    const quiet = now - a.lastEventAt;
    const line =
      `  #${a.issue} ${a.phase} [${a.model}] ${fmtDuration(now - a.phaseStartedAt)} in phase, ` +
      `${fmtDuration(now - a.startedAt)} total, ${mode === "codex" ? "cost=unreported" : "$" + a.costUsd.toFixed(2)} | last: ${a.lastEvent} (${fmtDuration(quiet)} ago)`;
    log("info", "status", line);
    if (a.model !== "-" && quiet > config.stallWarnMin * 60_000) {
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
  const pending: Promise<void>[] = [];
  for (const a of activity.values()) {
    const send = heartbeats.get(a.issue);
    if (!send) continue;
    const phase = `${a.phase} [${a.model}], last activity ${fmtDuration(Date.now() - a.lastEventAt)} ago`;
    pending.push(send(phase));
  }
  await Promise.all(pending);
}

async function main(): Promise<void> {
  await gh.verifyTargetRepository();
  if (config.dashboard && !once) {
    dashboard = new Dashboard({
      repo: config.repo, label: config.label, claimLabel: config.claimLabel,
      pollIntervalSec: config.pollIntervalSec,
      inventory: gh.dashboardInventory,
      standalone: standaloneWorkers,
      releaseEvidence: dashboardReleaseEvidence,
      advanceScopes: dashboardReleaseScopes,
      runtime: () => ({
        mode, maxParallel: config.maxParallel, running: [...running.keys()], modelRouting: MODEL_ROUTING,
        workers: [...activity.values()].map(worker => ({
          ...worker,
          model: worker.model in MODEL
            ? MODEL[worker.model as keyof typeof MODEL] || `CLI default (${worker.model})`
            : worker.model,
        })),
        done: doneCount, failed: failedCount,
        throughput: { ...throughput.snapshot(), lastPollMs },
        phase: shutdown.signal.aborted ? "stopping" : !initialized ? "starting" :
          Date.now() < dispatchAfter() ? "paused" : "running",
        pausedUntil: dispatchAfter(), nextPollAt,
        lastPoll: Date.now() < githubUntil ? lastPoll + " · GitHub API rate limit" : lastPoll,
      }),
    });
    try {
      let url: string;
      try { url = await dashboard.start(config.dashboardPort); }
      catch (error: any) {
        if (error.code !== "EADDRINUSE") throw error;
        url = await dashboard.start(0);
      }
      log("info", "nona", `dashboard: ${url}`);
    } catch (error: any) {
      log("warn", "nona", `dashboard unavailable: ${error.message}`);
      await dashboard.close();
      dashboard = undefined;
    }
  }
  log("info", "nona", `repo=${config.repo} label=${config.label} parallel=${config.maxParallel} provider=${config.provider} auth=${config.auth} mode=${mode} review=${config.review}`);
  log("info", "nona", `resources: priority=${config.priority} tests=${config.testPolicy} test-concurrency=${config.testConcurrency}`);
  log("info", "nona", `github status: every ${config.ghHeartbeatMin} min; pre-existing wip claims are observed only; recovery requires explicit operator ownership verification`);
  log("info", "nona", `commits as ${process.env.GIT_AUTHOR_NAME} <${process.env.GIT_AUTHOR_EMAIL}>${config.claimLabel ? `, claim label "${config.claimLabel}"` : ""}${config.repoEnvFile ? ` (repo settings: ${config.repoEnvFile})` : ""}`);
  log("info", "nona", `trusted: ${[...(await gh.trustedUsers())].join(", ")} (others need a "${config.approveCommand}" comment from them)`);
  log("info", "nona", `auto-merge=${config.autoMerge} (${config.mergeMethod}, CI fix attempts ${config.ciFixAttempts > 0 ? config.ciFixAttempts : "until green"}) auto-release=${config.autoRelease}`);
  log("info", "nona", `work-ahead=${config.workAhead} following milestone(s) for idle implementation slots; release order remains serial`);
  log("info", "nona", `models: ${Object.entries(MODEL).map(([t, m]) => `${t}=${m}`).join(" ")}`);
  log("info", "nona", `logs: ${logDir} (nona.log + issue-N.log) — follow with: npm run logs [issue]`);
  await gh.ensureLabels();
  await ensureClone();
  const base = config.baseBranch || (await gh.defaultBranch());
  log("info", "nona", `base branch: ${base}`);
  initialized = true;

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      log("warn", "nona", `${sig}: stopping ${running.size} agent(s)…`);
      shutdown.abort();
    });
  }
  const hb = setInterval(heartbeat, config.heartbeatSec * 1000);
  const ghHb = setInterval(() => void githubHeartbeat(), config.ghHeartbeatMin * 60_000);

  while (!shutdown.signal.aborted) {
    const pollStart = Date.now();
    // Sleeping through a transport pause is not a successful GitHub poll.
    // Preserve the last real result, its timestamp and its duration.
    if (pollStart >= dispatchAfter()) {
      try {
        pollFailed = false;
        await tick(base);
        dashboard?.pollFinished(!pollFailed);
      } catch (e: any) {
        dashboard?.pollFinished(false);
        if (!shutdown.signal.aborted) {
          lastPoll = "failed";
          log("error", "poll", `failed: ${e.message}`);
          pauseForTransport(e);
        }
      }
      lastPollMs = Date.now() - pollStart;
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

export const finished = main().finally(async () => {
  try { await dashboard?.close(); } finally { stopPreventingSleep?.(); }
}).catch((e) => {
  log("error", "nona", e.stack ?? String(e));
  process.exitCode = 1;
});
