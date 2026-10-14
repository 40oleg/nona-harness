import { setTimeout as sleep } from "node:timers/promises";
import type { AuthMode } from "./agent.js";
import { stateStore } from "./budget.js";
import { config } from "./config.js";
import { commitsAhead, createWorkspace, diffStat, ensureClone, push, removeWorkspace } from "./git.js";
import * as gh from "./github.js";
import { activity, fmtDuration, forIssue, log, setPhase } from "./log.js";
import { MODEL } from "./models.js";
import { runPipeline, StopError } from "./pipeline.js";
import { budgetReached } from "./state.js";

const once = process.argv.includes("--once");
const running = new Map<number, Promise<void>>();
const shutdown = new AbortController();

let mode: AuthMode =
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
/** Persisted api spend (all runs, across restarts), refreshed every tick. */
let apiSpent = 0;
let budgetWarned = false;

const fmtBudget = () => `$${apiSpent.toFixed(2)} / $${config.budgetUsd?.toFixed(2)}`;

function onBilling(): void {
  if (mode !== "api") return;
  mode = "subscription";
  log("warn", "nona", "API credits exhausted → switching to subscription (claude CLI login)");
}

function onRateLimit(resetsAt?: number): void {
  const until = resetsAt ?? Date.now() + config.rateLimitPauseMin * 60_000;
  if (until > pausedUntil) {
    pausedUntil = until;
    log("warn", "nona", `usage limit hit → no new issues until ${new Date(until).toLocaleString()}`);
  }
}

async function handle(issue: gh.Issue, base: string): Promise<void> {
  const ilog = forIssue(issue.number);
  const started = Date.now();
  const startedIn = mode;
  setPhase(issue.number, "setup");
  ilog.info(`start (${startedIn}): ${issue.title}`);
  await gh.claim(issue);
  const ws = await createWorkspace(issue.number, base);
  try {
    const out = await runPipeline(issue, ws, startedIn, shutdown.signal, ilog);
    setPhase(issue.number, "publish");
    if ((await commitsAhead(ws)) === 0) throw new Error("Agents made no changes.");
    ilog.info(`diff:\n${await diffStat(ws)}`);
    await push(ws);
    const prUrl = await gh.openPR(issue, ws.branch, base, out.body, out.draft);
    await gh.markDone(issue, prUrl);
    doneCount++;
    ilog.info(`✔ ${out.draft ? "draft " : ""}PR ${prUrl}`);
  } catch (e: any) {
    if (shutdown.signal.aborted) {
      ilog.warn("stopped by shutdown → back to queue");
      await gh.release(issue, "🤖 nona was stopped before finishing; the issue is back in the queue.").catch(() => {});
    } else if (e instanceof StopError && e.stop === "billing" && startedIn === "api" && config.auth === "auto") {
      ilog.warn("API credits ran out → back to queue, will retry on subscription");
      onBilling();
      await gh.release(issue).catch(() => {});
    } else if (e instanceof StopError && e.stop === "rate_limit") {
      ilog.warn("usage limit → back to queue");
      onRateLimit(e.resetsAt);
      await gh.release(issue).catch(() => {});
    } else {
      failedCount++;
      ilog.error(`✘ failed: ${e.message}`);
      await gh.markFailed(issue, e.message).catch((err) => ilog.error(`could not mark failed: ${err.message}`));
    }
  } finally {
    const a = activity.get(issue.number);
    totalCost += a?.costUsd ?? 0;
    ilog.info(`finished in ${fmtDuration(Date.now() - started)}, cost $${(a?.costUsd ?? 0).toFixed(2)}`);
    activity.delete(issue.number);
    await removeWorkspace(ws);
  }
}

async function tick(base: string): Promise<void> {
  try {
    apiSpent = (await stateStore.read()).apiSpentUsd;
  } catch (e: any) {
    log("warn", "nona", `could not read state: ${e.message}`);
  }
  if (budgetReached(apiSpent, config.budgetUsd)) {
    lastPoll = `budget cap reached (${fmtBudget()})`;
    if (!budgetWarned) {
      budgetWarned = true;
      log("warn", "nona", `api budget cap reached (${fmtBudget()}) → no new issues; raise NONA_BUDGET_USD and restart to resume`);
    }
    return;
  }
  if (Date.now() < pausedUntil) {
    lastPoll = `paused until ${new Date(pausedUntil).toLocaleTimeString()}`;
    return;
  }
  const free = config.maxParallel - running.size;
  if (free <= 0) {
    lastPoll = "all slots busy";
    return;
  }
  const issues = (await gh.listFreeIssues()).filter((i) => !running.has(i.number));
  lastPoll = `${issues.length} free issue(s)`;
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
    `spent=$${totalCost.toFixed(2)}` +
    (config.budgetUsd !== undefined ? ` api=$${apiSpent.toFixed(2)}/$${config.budgetUsd.toFixed(2)}` : "") +
    (budgetReached(apiSpent, config.budgetUsd) ? " BUDGET CAP REACHED" : "") +
    ` | last poll: ${lastPoll}` +
    (running.size < config.maxParallel && nextPollAt > now ? `, next in ${fmtDuration(nextPollAt - now)}` : "");
  log("info", "status", head);
  for (const a of activity.values()) {
    const quiet = now - a.lastEventAt;
    const line =
      `  #${a.issue} ${a.phase} [${a.model}] ${fmtDuration(now - a.phaseStartedAt)} in phase, ` +
      `${fmtDuration(now - a.startedAt)} total, $${a.costUsd.toFixed(2)} | last: ${a.lastEvent} (${fmtDuration(quiet)} ago)`;
    log("info", "status", line);
    if (quiet > config.stallWarnMin * 60_000) {
      log("warn", "status", `#${a.issue} no agent events for ${fmtDuration(quiet)} — may be stuck (timeout at ${config.agentTimeoutMin}m)`, a.issue);
    }
  }
}

async function main(): Promise<void> {
  log("info", "nona", `repo=${config.repo} label=${config.label} parallel=${config.maxParallel} auth=${config.auth} mode=${mode} review=${config.review}`);
  log("info", "nona", `models: ${Object.entries(MODEL).map(([t, m]) => `${t}=${m}`).join(" ")}`);
  log("info", "nona", `logs: ${config.workDir}/logs (nona.log + issue-N.log)`);
  apiSpent = (await stateStore.read()).apiSpentUsd;
  log("info", "nona", `api spent so far $${apiSpent.toFixed(2)}, ${config.budgetUsd === undefined ? "no cap" : `cap $${config.budgetUsd.toFixed(2)}`}`);
  if (budgetReached(apiSpent, config.budgetUsd)) {
    budgetWarned = true;
    log("warn", "nona", `api budget cap reached (${fmtBudget()}) → no new issues until NONA_BUDGET_USD is raised and the harness restarted`);
  }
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

  while (!shutdown.signal.aborted) {
    try {
      await tick(base);
    } catch (e: any) {
      log("error", "poll", `failed: ${e.message}`);
    }
    if (once) break;
    nextPollAt = Date.now() + config.pollIntervalSec * 1000;
    await sleep(config.pollIntervalSec * 1000, undefined, { signal: shutdown.signal }).catch(() => {});
  }

  await Promise.allSettled(running.values());
  clearInterval(hb);
  log("info", "nona", `bye — done=${doneCount} failed=${failedCount} spent=$${totalCost.toFixed(2)}`);
}

main().catch((e) => {
  log("error", "nona", e.stack ?? String(e));
  process.exit(1);
});
