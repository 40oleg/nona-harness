import { constants as osConstants, hostname, setPriority } from "node:os";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { NETWORK_TEXT, type AuthMode } from "./agent.js";
import { config, labels } from "./config.js";
import { baseHead, commitsAhead, createWorkspace, diffStat, ensureClone, removeWorkspace, workspaceHead, type Workspace } from "./git.js";
import * as gh from "./github.js";
import { activity, fmtDuration, forIssue, log, logDir, setPhase } from "./log.js";
import { MODEL } from "./models.js";
import { unclaimedMaintenanceIssue } from "./maintenance.js";
import { runPipeline, StopError } from "./pipeline.js";
import { publishPR } from "./publication.js";
import { currentVersion, ensureMilestone, tendCurrentVersion, maintainPRs, manageReleases, releaseGate, type JobCtx, type Job } from "./release.js";

const once = process.argv.includes("--once");
const running = new Map<number, Promise<void>>();
const maintenanceHeartbeats = new Map<number, Job["heartbeat"]>();
/** Setup has no verified ordinary claim, so it must not refresh a cached status comment. */
const preparing = new Set<number>();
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

/** Cleanup-only ordinary completion observation. This has no maintenance nonce/event
 * proof and is not an atomic cross-host claim. Missing/stale/foreign data holds work. */
async function ordinaryCompletion(issue: gh.Issue, ws: Workspace, prUrl: string, head: string, terminalAt: number): Promise<void> {
  if (shutdown.signal.aborted) throw new Error("shutdown before workspace cleanup");
  const url = new URL(prUrl);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash ||
      !match || `${match[1]}/${match[2]}`.toLowerCase() !== config.repo.toLowerCase()) throw new Error("Unverified publication URL");
  const pr = await gh.maintenanceAPI(`repos/${config.repo}/pulls/${match[3]}`);
  const remote = await baseHead(ws.branch);
  const current = await currentVersion();
  const fresh = await gh.getIssue(issue.number);
  const status = await gh.readStatus(issue.number);
  const pages = await gh.maintenanceAPI("--paginate", "--slurp", `repos/${config.repo}/issues/${issue.number}/comments?per_page=100`);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error("Unknown completion comment inventory");
  for (const c of pages.flat()) {
    if (typeof c?.body !== "string") throw new Error("Unknown completion comment metadata");
    for (const marker of ["<!-- nona-status ", "<!-- nona-maintenance "]) {
      if (!c.body.includes(marker.trim())) continue;
      const tail = c.body.slice(c.body.indexOf(marker) + marker.length);
      let state: unknown;
      try { state = JSON.parse(tail.slice(0, tail.indexOf(" -->"))).state; } catch { throw new Error("Unknown foreign completion status"); }
      if (!["done", "failed", "released"].includes(String(state))) throw new Error("Active or unknown foreign completion status");
    }
  }
  const ts = Date.parse(status?.ts ?? "");
  if (!unclaimedMaintenanceIssue(fresh, current) || fresh.number !== issue.number || !issue.milestone ||
      fresh.milestone?.number !== issue.milestone.number || fresh.milestone?.title !== issue.milestone.title ||
      !fresh.labels?.some(l => l.name === labels.done) || fresh.labels.some(l => l.name === labels.failed) ||
      status?.state !== "done" || status.phase !== "finished" || status.host !== hostname() || status.pid !== process.pid ||
      !Number.isFinite(ts) || ts < terminalAt || ts > Date.now() || status.note !== `PR: ${prUrl}` ||
      pr?.number !== Number(match[3]) || pr.state !== "open" || pr.head?.ref !== ws.branch || pr.base?.ref !== ws.base ||
      pr.head?.repo?.full_name?.toLowerCase() !== config.repo.toLowerCase() || pr.base?.repo?.full_name?.toLowerCase() !== config.repo.toLowerCase() ||
      pr.head?.sha !== head || remote !== head || !/^[a-f\d]{40}$/i.test(pr.base?.sha ?? "")) throw new Error("Publication/ordinary completion readback missing, stale or changed");
  if (shutdown.signal.aborted) throw new Error("shutdown during workspace cleanup observation");
  ws.cleanupEvidence = { jobOutcome: "published", completion: { status, issue: fresh, pr, remote, terminalAt,
    guard: "ordinary observation; weaker than maintenance nonce/event proof" } };
}

async function handle(issue: gh.Issue, base: string): Promise<void> {
  const ilog = forIssue(issue.number);
  const started = Date.now();
  const startedIn = mode;
  preparing.add(issue.number);
  setPhase(issue.number, "setup");
  ilog.info(`start (${startedIn}): ${issue.title}`);
  let ws: Workspace | undefined;
  let claimed = false;
  let prUrl: string | undefined;
  let published: { terminalAt: number } | undefined;
  let originalOutcome: unknown = { kind: "setup" };
  try {
    // Refusal or partial preparation must not create a working/blocked claim. In
    // particular, retained work is never removed just to make a queued issue runnable.
    if (shutdown.signal.aborted) throw new Error("stopped before workspace preparation");
    ws = await createWorkspace(issue.number, base);
    const fresh = await gh.getIssue(issue.number);
    const current = await currentVersion();
    if (shutdown.signal.aborted) throw new Error("stopped during workspace preparation");
    if (fresh.number !== issue.number || !unclaimedMaintenanceIssue(fresh, current) ||
      !fresh.labels!.some(l => l.name === config.label) ||
      fresh.labels!.some(l => l.name === labels.done || l.name === labels.failed))
      throw new Error("issue eligibility changed or ownership metadata is unknown after workspace preparation");
    issue = fresh;
    await gh.claim(issue);
    claimed = true;
    preparing.delete(issue.number);
    await ensureMilestone(issue, ilog).catch((e) => ilog.warn(`could not assign a version: ${e.message}`));
    if (ws.resumed) ilog.info(`found pushed work on ${ws.branch} from an earlier run`);
    const out = await runPipeline(issue, ws, startedIn, shutdown.signal, ilog);
    setPhase(issue.number, "publish");
    if ((await commitsAhead(ws)) === 0) {
      if (!out.noChangesNeeded) throw new Error("Agents made no changes.");
      await gh.closeVerified(issue, out.body);
      doneCount++;
      ilog.info("✔ verified, no changes needed → issue closed");
      return;
    }
    ilog.info(`diff:\n${await diffStat(ws)}`);
    prUrl = await publishPR(issue, ws, base, out, ilog);
    const terminalAt = Date.now();
    await gh.markDone(issue, prUrl);
    published = { terminalAt };
    originalOutcome = { kind: "published", prUrl };
    doneCount++;
    ilog.info(`✔ ${out.draft ? "draft " : ""}PR ${prUrl}`);
  } catch (e: any) {
    originalOutcome = { kind: prUrl ? "published-terminal-unverified" : "failed-or-aborted", name: e.name, message: e.message, stack: e.stack, stop: e.stop, resetsAt: e.resetsAt };
    if (prUrl) {
      ilog.warn(`published ${prUrl}; terminal delivery unverified: ${e.message}; workspace retained`);
    } else if (!claimed) {
      // A failed claim call may have delivered some mutations. Without verified
      // ownership, neither generic terminal helpers nor workspace deletion are safe.
      failedCount++;
      setupHolds.add(issue.number);
      ilog.warn(`setup held: ${e.message}; worker startup unverified; no terminal/label cleanup attempted${ws ? `; uncertain workspace retained at ${ws.dir}` : ""}; coordinator intervention required`);
    } else if (shutdown.signal.aborted) {
      ilog.warn("stopped by shutdown → back to queue");
      await gh.release(issue, "The harness was stopped before finishing; back in the queue. Pushed work will be continued.").catch(() => {});
    } else if (e instanceof StopError && e.stop === "billing" && startedIn === "api" && config.auth === "auto") {
      ilog.warn("API credits ran out → back to queue, will retry on subscription");
      onBilling();
      await gh.release(issue, "API credits ran out; will be retried on the subscription.").catch(() => {});
    } else if (isNetwork(e)) {
      ilog.warn(`network problem → back to queue, pushed work will be continued (${String(e.message).slice(0, 160)})`);
      onNetwork();
      await gh.release(issue, "Network problem (GitHub or the API was unreachable); back in the queue. Pushed work will be continued.").catch(() => {});
    } else if (e instanceof StopError && e.stop === "rate_limit") {
      ilog.warn("usage limit → back to queue");
      onRateLimit(e.resetsAt);
      await gh.release(issue, "Usage limit reached; will be retried after it resets.").catch(() => {});
    } else {
      failedCount++;
      ilog.error(`✘ failed: ${e.message}`);
      await gh.markFailed(issue, e.message).catch((err) => ilog.error(`could not mark failed: ${err.message}`));
    }
  } finally {
    const a = activity.get(issue.number);
    totalCost += a?.costUsd ?? 0;
    ilog.info(`finished in ${fmtDuration(Date.now() - started)}, ${startedIn === "codex" ? "cost unreported" : "cost $" + (a?.costUsd ?? 0).toFixed(2)}`);
    activity.delete(issue.number);
    preparing.delete(issue.number);
    if (ws && (claimed || existsSync(ws.dir))) {
      try {
        ws.cleanupEvidence = { jobOutcome: published ? "published" : "unpublished-or-uncertain", completion: originalOutcome };
        // publishPR may have committed a CI-label refresh. Capture only AFTER it
        // and markDone; a cleanup failure never becomes a second failed job.
        const head = published ? await workspaceHead(ws) : undefined;
        const cleanup = await removeWorkspace(ws, head, published ? () => ordinaryCompletion(issue, ws!, prUrl!, head!, published!.terminalAt) : undefined);
        const message = `workspace cleanup ${cleanup.kind}: ${cleanup.reason}; path ${cleanup.verifiedPath ?? cleanup.requestedPath}; receipt ${cleanup.receiptPath ?? "unverified"}; archive ${cleanup.archivePath ?? "none verified"}`;
        if (cleanup.kind === "removed" && cleanup.receiptVerified) ilog.info(message); else ilog.warn(message);
      } catch (error) {
        ilog.warn(`workspace cleanup observation unknown at ${ws.dir}: ${String((error as Error).message)}`);
      }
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
      if (e instanceof StopError && e.stop === "billing" && mode === "api" && config.auth === "auto") onBilling();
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
  if (free <= 0) return;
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

/** Lower our own priority; on Windows and Unix, agents, builds and tests we spawn inherit it. */
function lowerPriority(): void {
  if (config.priority === "normal") return;
  const p = config.priority === "low" ? osConstants.priority.PRIORITY_LOW : osConstants.priority.PRIORITY_BELOW_NORMAL;
  try {
    setPriority(p);
  } catch (e: any) {
    log("warn", "nona", `could not lower process priority: ${e.message}`);
  }
}

/**
 * Keep Windows from going to sleep on idle while the harness runs (on battery the laptop slept after
 * 15 min and froze agents, CI fixes and merges for hours). Closing the lid or choosing Sleep still
 * works. A helper process holds ES_SYSTEM_REQUIRED and dies with the harness.
 */
function preventSleep(): void {
  if (process.platform !== "win32" || !config.preventSleep) return;
  const ps = `Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);';` +
    `[W.P]::SetThreadExecutionState([uint32]2147483649) | Out-Null; while ($true) { Start-Sleep 3600 }`;
  try {
    const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", windowsHide: true });
    child.on("error", (e) => log("warn", "nona", `could not keep the computer awake: ${e.message}`));
    const stop = () => { try { child.kill(); } catch { /* already gone */ } };
    process.on("exit", stop);
    log("info", "nona", "keeping the computer awake while running (NONA_PREVENT_SLEEP=false to allow sleep)");
  } catch (e: any) {
    log("warn", "nona", `could not keep the computer awake: ${e.message}`);
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
}

/**
 * Issues marked wip that nobody is working on any more go back to the queue. A run counts as dead
 * when its status comment is older than NONA_STALE_AFTER, or it ran on this machine and its process
 * is gone. Work it already pushed is resumed (or redone) by the next run.
 */
async function recoverStale(current: string | undefined): Promise<void> {
  if (!current) return;
  for (const issue of await gh.listWip()) {
    if (running.has(issue.number) || setupHolds.has(issue.number)) continue;
    if (issue.milestone?.title !== current) continue;
    const st = await gh.readStatus(issue.number).catch(() => null);
    const age = st?.ts ? Date.now() - Date.parse(st.ts) : Infinity;
    // ours but not running (e.g. its release failed while offline) counts as dead too
    const sameHostDead = st?.host === hostname() && st.pid !== undefined && (st.pid === process.pid || !pidAlive(st.pid));
    // finished / released runs: the wip label is just lagging behind (GitHub lists are eventually consistent)
    if (st && st.state !== "working") continue;
    if (st && age < config.staleMin * 60_000 && !sameHostDead) continue; // alive elsewhere
    const why = !st
      ? "no status comment"
      : sameHostDead
        ? `its process ${st.pid} on this machine is gone`
        : `last status update ${fmtDuration(age)} ago on ${st.host}`;
    log("warn", "nona", `#${issue.number} is wip but abandoned (${why}) → back to queue; pushed work will be resumed`, issue.number);
    await gh.release(issue, `The previous run was abandoned (${why}). Back in the queue; work it already pushed to \`nona/issue-${issue.number}\` will be continued or redone.`).catch(() => {});
  }
}

/** Refresh the status comment of every issue this harness is working on. */
async function githubHeartbeat(): Promise<void> {
  for (const a of activity.values()) {
    const maintenance = maintenanceHeartbeats.get(a.issue);
    if (!maintenance && preparing.has(a.issue)) continue;
    const status: gh.Status = {
      state: "working",
      phase: `${a.phase} [${a.model}], last activity ${fmtDuration(Date.now() - a.lastEventAt)} ago`,
      startedAt: new Date(a.startedAt).toISOString().replace("T", " ").slice(0, 16) + " UTC",
    };
    await (maintenance ? maintenance(status.phase) : gh.updateStatus(a.issue, status))
      .catch((e) => log("warn", `#${a.issue}`, `status update failed: ${e.message}`, a.issue));
  }
}

async function main(): Promise<void> {
  lowerPriority();
  preventSleep();
  log("info", "nona", `repo=${config.repo} label=${config.label} parallel=${config.maxParallel} provider=${config.provider} auth=${config.auth} mode=${mode} review=${config.review}`);
  log("info", "nona", `resources: priority=${config.priority} tests=${config.testPolicy} test-concurrency=${config.testConcurrency}`);
  log("info", "nona", `github status: every ${config.ghHeartbeatMin} min, wip issues older than ${config.staleMin} min are taken over`);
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
process.on("uncaughtException", (e) => log("error", "nona", `uncaught: ${e.stack ?? e}`));
process.on("unhandledRejection", (e: any) => log("error", "nona", `unhandled rejection: ${e?.stack ?? e}`));

main().catch((e) => {
  log("error", "nona", e.stack ?? String(e));
  process.exit(1);
});
