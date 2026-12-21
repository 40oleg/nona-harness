import { isNonaTarget } from "./nona-target.js";
import { RefreshQueue, type RefreshCandidate } from "./refresh-queue.js";
import { runAgent, type AuthMode } from "./agent.js";
import { AgentCleanupError } from "./agent-process.js";
import { config, labels } from "./config.js";
import {
  baseHead, commitAll, createWorkspace, hasConflicts, mergeBaseInto, remoteTagExists, removeWorkspace, stageResolvedConflicts, tagAndPush, workspaceHead, type Workspace,
} from "./git.js";
import * as gh from "./github.js";
import { pushWithVerifiedLabels } from "./publication.js";
import * as lead from "./leadtime.js";
import { forIssue, log, setPhase, type IssueLog } from "./log.js";
import { MODEL, type Tier } from "./models.js";
import { StopError } from "./pipeline.js";
import { readReleaseStatus } from "./release-status.js";
import { MaintenanceClaim, unclaimedMaintenanceIssue } from "./maintenance.js";

// ---- versions -------------------------------------------------------------------------------

type Ver = [number, number, number];

export function parseVer(s: string): Ver | null {
  const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?\s*$/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}
const cmp = (a: Ver, b: Ver) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const fmt = (v: Ver) => `v${v.join(".")}`;
/** Milestone title → git tag, e.g. "0.13" → "v0.13.0". */
export const tagFor = (title: string) => {
  const v = parseVer(title);
  return v ? fmt(v) : title;
};

export function isReleaseIssue(i: { title: string; labels?: { name: string }[] }): boolean {
  // the release label, or a title like "release 0.13" / "Release v1.2.0"
  return (i.labels ?? []).some((l) => l.name === labels.release) || /^\s*release\s+v?\d+\.\d+(\.\d+)?\s*$/i.test(i.title);
}

/**
 * Every issue the harness takes belongs to a version (GitHub milestone). Without one it gets the
 * nearest open version whose release has not started yet and that has fewer than NONA_VERSION_SIZE
 * issues, or a new next-minor version.
 * A "release X" issue goes to milestone vX.
 */
/** Issues this process put into each version (milestone title → issue numbers). */
const assigned = new Map<string, Set<number>>();
/** Versions this process gave a release issue to (GitHub lists may not show it yet). */
const frozen = new Set<string>();

export async function ensureMilestone(issue: gh.Issue, ilog: IssueLog): Promise<string> {
  if (issue.milestone) return issue.milestone.title;
  const all = await gh.listMilestones("all");
  let title: string | undefined;

  if (isReleaseIssue(issue)) {
    const m = issue.title.match(/(\d+\.\d+(?:\.\d+)?)/);
    if (m) {
      const tag = tagFor(m[1]);
      const existing = all.find((x) => tagFor(x.title) === tag);
      title = existing?.title ?? (await gh.createMilestone(tag)).title;
    }
  }

  // the first free minor version after the latest tag: a far-ahead milestone made by hand (e.g. v0.30.0
  // for parked work) must not make the harness skip or fill ahead of every version in between
  const tags = (await gh.listTags()).map(parseVer).filter((v): v is Ver => !!v).sort(cmp);
  const taken = new Set([...all.map((m) => tagFor(m.title)), ...tags.map(fmt)]);
  const lastTag = tags[tags.length - 1] ?? [0, 0, 0];
  let gap: Ver = [lastTag[0], lastTag[1] + 1, 0];
  while (taken.has(fmt(gap))) gap = [gap[0], gap[1] + 1, 0];

  if (!title) {
    const open = all
      .filter((m) => m.state === "open" && parseVer(m.title))
      .sort((a, b) => cmp(parseVer(a.title)!, parseVer(b.title)!));
    for (const m of open) {
      if (cmp(parseVer(m.title)!, gap) > 0) break; // a free version comes first
      const issues = await gh.issuesInMilestone(m.title);
      if (issues.some(isReleaseIssue) || frozen.has(m.title)) continue; // release started → frozen
      // GitHub lists lag behind edits, so also count what we assigned ourselves
      const members = new Set([...issues.map((i) => i.number), ...(assigned.get(m.title) ?? [])]);
      for (const i of issues) if (isReleaseIssue(i)) members.delete(i.number);
      if (members.size < config.versionSize) {
        title = m.title;
        break;
      }
    }
  }

  if (!title) {
    title = fmt(gap);
    await gh.createMilestone(title);
    log("info", "versions", `created version ${title}`);
  }

  const eligible = await gh.getIssue(issue.number);
  if (eligible.number !== issue.number || eligible.milestone != null || eligible.state !== "OPEN" ||
      !Array.isArray(eligible.assignees) || eligible.assignees.length || !Array.isArray(eligible.labels) ||
      !eligible.labels.some(l => l.name === config.label) || eligible.labels.some(l => [labels.wip, labels.done, labels.failed, config.claimLabel].includes(l.name)))
    throw new Error(`Issue #${issue.number} eligibility or milestone changed during assignment`);
  const release = isReleaseIssue(issue);
  await gh.setMilestone(issue.number, title);
  if (release) await gh.addLabel(issue.number, labels.release);
  const verified = await gh.getIssue(issue.number);
  if (verified.number !== issue.number || verified.milestone?.title !== title ||
      !Number.isSafeInteger(verified.milestone.number) || verified.milestone.number <= 0 ||
      (release && !verified.labels?.some(l => l.name === labels.release)))
    throw new Error(`Issue #${issue.number} milestone or release label assignment unverified`);
  issue.milestone = { number: verified.milestone.number, title };
  if (release) {
    frozen.add(title);
    if (!issue.labels?.some(l => l.name === labels.release)) issue.labels = [...(issue.labels ?? []), { name: labels.release }];
  } else assigned.set(title, new Set([...(assigned.get(title) ?? []), issue.number]));
  ilog.info(`version · ${title}`);
  return title;
}

const requiresReleaseEvidence = (title: string) => cmp(parseVer(title)!, parseVer(config.releaseEnforcementFloor)!) >= 0;
const isReleaseAnchor = (title: string) => config.releaseEnforcementFloorConfigured && tagFor(title) === tagFor(config.releaseEnforcementFloor);

/** Missing known versions hold their place; inspect them only when earlier versions are finished. */
function* orderedMilestones(milestones: gh.Milestone[], tags: Iterable<string>): Generator<gh.Milestone> {
  const versions: { title: string; milestone?: gh.Milestone }[] = milestones
    .filter((ms) => parseVer(ms.title) && (ms.state === "open" || requiresReleaseEvidence(ms.title)))
    .map((milestone) => ({ title: milestone.title, milestone }));
  const known = new Set(versions.map((version) => tagFor(version.title)));
  const required = [...tags].filter((tag) => parseVer(tag) && requiresReleaseEvidence(tag)).map(tagFor);
  if (config.releaseEnforcementFloorConfigured) required.push(tagFor(config.releaseEnforcementFloor));
  for (const title of required) {
    if (known.has(title)) continue;
    versions.push({ title });
    known.add(title);
  }
  versions.sort((a, b) => cmp(parseVer(a.title)!, parseVer(b.title)!));
  for (const version of versions) {
    if (!version.milestone) throw new Error(`Milestone ${version.title} is unavailable; cannot verify release completion`);
    yield version.milestone;
  }
}

/** An empty members response cannot override populated or unavailable snapshot counters. */
function verifyMilestoneMembers(ms: gh.Milestone, issues: gh.MilestoneIssue[]): void {
  if (issues.length === 0 && (ms.open_issues !== 0 || ms.closed_issues !== 0))
    throw new Error(`Milestone ${ms.title} returned no issues without verified zero snapshot counters`);
}

/** Completion additionally needs an explicit REST check that includes both issues and PRs. */
async function milestoneWorkClosed(ms: gh.Milestone, issues: gh.MilestoneIssue[]): Promise<boolean> {
  if (ms.open_issues !== 0 || !Number.isSafeInteger(ms.closed_issues) || ms.closed_issues < 0 ||
    issues.some((issue) => issue.state === "OPEN")) return false;
  try {
    return await gh.milestoneHasNoOpenMembers(ms.number);
  } catch (e: any) {
    once(`open-members-unavailable-${ms.number}`, () => log("warn", "release", `${ms.title}: open issue/PR membership is unavailable; holding completion (${e.message})`));
    return false;
  }
}

/** The oldest unfinished version, including prematurely closed milestones at the enforcement floor. */
export async function currentVersion(): Promise<string | undefined> {
  const tags = new Set(await gh.listTags());
  const versions = orderedMilestones(await gh.listMilestones("all"), tags);
  for (const m of versions) {
    const strict = requiresReleaseEvidence(m.title);
    const tagged = tags.has(tagFor(m.title));
    if (!strict && tagged) continue; // historical compatibility before the explicit floor
    const issues = await gh.issuesInMilestone(m);
    verifyMilestoneMembers(m, issues);
    if (issues.length === 0 && !assigned.has(m.title) && m.state === "open" && !tagged && !isReleaseAnchor(m.title)) continue;
    if (strict && tagged) {
      const status = await readReleaseStatus(tagFor(m.title));
      if (status.complete && m.state === "closed" && (await milestoneWorkClosed(m, issues))) continue;
      const why = status.complete ? "milestone closure, member states or counters are not verified" : status.reason;
      once(`release-wait-${m.title}-${why}`, () => log("info", "versions", `${m.title} remains current: ${why}`));
    }
    return m.title;
  }
  return undefined;
}

/** Milestone of an issue, cached for a few minutes (one lookup per PR per poll would be too many). */
const msCache = new Map<number, { title: string | null; at: number }>();
async function milestoneOf(n: number): Promise<string | null> {
  const c = msCache.get(n);
  if (c && Date.now() - c.at < 5 * 60_000) return c.title;
  const title = (await gh.getIssue(n)).milestone?.title ?? null;
  msCache.set(n, { title, at: Date.now() });
  return title;
}

/**
 * Versions ship in order, so every open issue of the current version must get done. Issues there
 * without the harness label are adopted (trusted author, nobody on it). Claimed issues remain
 * blockers regardless of age; completing the release never authorizes moving another worker's work.
 */
export async function tendCurrentVersion(current: string): Promise<void> {
  if (!config.adoptVersionIssues) return;
  const trusted = await gh.trustedUsers();
  const members = (await gh.issuesInMilestone(current)).filter((i) => !isReleaseIssue(i));
  const open = members.filter((i) => i.state === "OPEN");
  for (const i of open) {
    if (i.labels.some((l) => l.name === labels.failed)) {
      const m = await gh.issueMeta(i.number);
      if (m.isPR || m.assignees.length > 0 || (!!config.claimLabel && m.labels.includes(config.claimLabel))) {
        once(`retry-claimed-${i.number}-${current}`, () => log("info", "versions", `#${i.number} in ${current} is claimed → preserving its failure state and waiting`, i.number));
        continue;
      }
      await retryFailed(i.number, current);
      continue;
    }
    if (i.labels.some((l) => l.name === config.label)) continue;
    const m = await gh.issueMeta(i.number);
    if (m.isPR) continue;
    const tag = `#${i.number}`;
    const claimed = m.assignees.length > 0 || (!!config.claimLabel && m.labels.includes(config.claimLabel));
    if (!claimed) {
      if (!trusted.has(m.author)) {
        once(`adopt-untrusted-${i.number}`, () => log("warn", "versions", `${tag} in ${current} is by ${m.author}, not trusted → not adopting; it blocks ${current} until someone handles it`, i.number));
        continue;
      }
      await gh.addLabel(i.number, config.label);
      await gh.comment({ number: i.number } as gh.Issue, `🤖 nona: this issue is in the current version \`${current}\` and nobody is on it, so the harness takes it (label \`${config.label}\`). Versions ship in order; ${current} cannot be released before it is done.`).catch(() => {});
      log("info", "versions", `${tag} adopted: open in current version ${current} with nobody on it`, i.number);
      continue;
    }
    once(`foreign-${i.number}-${current}`, () => log("info", "versions", `${tag} in ${current} is claimed by someone else → waiting; its claim and milestone are preserved`, i.number));
  }
}

const RETRY_MARK = "🤖 nona: retrying";

/**
 * A failed issue of the current version blocks its release, so it goes back to the queue (up to
 * NONA_VERSION_RETRIES times). Its pushed branch is kept: the next run continues from it.
 */
async function retryFailed(n: number, current: string): Promise<void> {
  const tries = await gh.countPRComments(n, RETRY_MARK);
  if (tries >= config.versionRetries) {
    once(`retry-max-${n}`, () => log("warn", "versions", `#${n} failed ${tries + 1} times and blocks ${current} — needs a human (remove ${labels.failed} to try again)`, n));
    return;
  }
  await gh.comment({ number: n } as gh.Issue, `${RETRY_MARK} (${tries + 1}/${config.versionRetries}): this issue blocks the release of \`${current}\`, so the harness tries again, continuing from the pushed branch.`).catch(() => {});
  await gh.setLabels(n, [], [labels.failed]);
  log("info", "versions", `#${n} failed but blocks ${current} → retry ${tries + 1}/${config.versionRetries}`, n);
}

/** A release issue may only be worked on once every other issue of its version is closed. */
export async function releaseGate(issue: gh.Issue, ilog: IssueLog): Promise<boolean> {
  if (!isReleaseIssue(issue)) return true;
  const title = await ensureMilestone(issue, ilog);
  const others = (await gh.issuesInMilestone(title)).filter((i) => !isReleaseIssue(i) && i.state === "OPEN");
  if (others.length) return false;
  try {
    const required = releaseIssueLabels();
    await gh.ensureIssueMetadata(issue.number, required, title, "dispatch");
    // Keep the selection's title, body and other labels pinned. Only the required
    // additions verified by this repair may become inputs to ordinary claiming.
    const prior = issue.labels ?? [];
    issue.labels = [...prior, ...required.filter(name => !prior.some(l => l.name === name)).map(name => ({ name }))];
    return true;
  } catch (error: any) {
    ilog.warn(`release issue metadata could not be verified; dispatch is held: ${error.message}`);
    return false;
  }
}

const releaseIssueLabels = () => [...new Set([config.label, labels.release, ...config.releaseIssueLabels])];

// ---- auto-merge -----------------------------------------------------------------------------

const CI_MARK = "🤖 nona: CI failed";
const notified = new Set<string>();
/** When this process last pushed to an issue's PR branch: its checks are stale until CI picks up the new head. */
const recentPush = new Map<number, number>();
const refreshQueue = new RefreshQueue();
const pushGraceMs = () => Math.max(config.noCiWaitMin, 5) * 60_000;
function once(key: string, fn: () => void): void {
  if (notified.has(key)) return;
  notified.add(key);
  fn();
}

export interface JobCtx {
  base: string;
  mode: () => AuthMode;
  signal: AbortSignal;
}

export interface Job {
  issue: number;
  kind: "conflicts" | "ci-fix" | "update-branch";
  run: () => Promise<void>;
  heartbeat: (phase: string) => Promise<void>;
}

/** Ordinary guards reject every claim; only a job's exact owned protocol can recognize its own. */
function maintenanceAllowed(issue: gh.Issue, current: string | undefined): boolean {
  if (unclaimedMaintenanceIssue(issue, current)) return true;
  const reason = !current || issue.milestone?.title !== current ? "version changed" :
    typeof issue.state !== "string" || issue.state.toUpperCase() !== "OPEN" ? "issue is closed or its state is unknown" :
    !Array.isArray(issue.assignees) || issue.assignees.length > 0 ? "issue is assigned or assignee metadata is unknown" :
    !Array.isArray(issue.labels) || !issue.labels.every(label => typeof label?.name === "string") ? "label metadata is unknown" :
    issue.labels.some(label => label.name === labels.wip || (!!config.claimLabel && label.name === config.claimLabel)) ? "issue is claimed by a worker" : null;
  if (!reason) return true;
  once(`maintenance-owner-${issue.number}-${reason}`, () =>
    log("info", `#${issue.number}`, `PR maintenance held: ${reason}; worker state is preserved`, issue.number));
  return false;
}

function maintenanceJob(n: number, kind: Job["kind"], pr: gh.PrInfo, ctx: JobCtx, attempt = 1): Job {
  let owned: { controller: AbortController; claim?: MaintenanceClaim; active: boolean } | undefined;
  return {
    issue: n, kind,
    heartbeat: async phase => {
      const run = owned;
      if (!run?.active) return; // not acquired/running, or already settled
      try {
        await run.claim?.heartbeat(phase);
      } catch (error) {
        // Ownership/read/delivery uncertainty stops this agent, never other slots.
        // The claim also latches the failure so terminal cleanup cannot revive it.
        if (run.active) run.controller.abort(error);
        throw error;
      }
    },
    run: async () => {
      if (owned) throw new Error("PR maintenance attempt already started");
      const run = { controller: new AbortController(), claim: undefined as MaintenanceClaim | undefined, active: true };
      owned = run;
      const stop = () => run.controller.abort(ctx.signal.reason);
      ctx.signal.addEventListener("abort", stop, { once: true });
      if (ctx.signal.aborted) stop();
      try {
        await branchJob(n, kind, pr, { ...ctx, signal: run.controller.signal }, attempt, claim => { run.claim = claim; });
      } finally {
        run.active = false;
        ctx.signal.removeEventListener("abort", stop);
      }
    },
  };
}

/**
 * Walk the harness's open PRs: merge the green ones, bring outdated ones up to date, and return
 * worker jobs for conflicts, failing CI and API-only branch updates.
 */
export async function maintainPRs(busy: (n: number) => boolean, ctx: JobCtx): Promise<Job[]> {
  const jobs: Job[] = [];
  const eligible = new Map<number, RefreshCandidate>();
  let merged = false;
  const current = await currentVersion();
  for (const pr of await gh.listHarnessPRs(ctx.base)) {
    const n = Number(pr.headRefName.split("-").pop());
    const tag = `#${n}`;
    if (busy(n) || pr.isDraft) continue;
    // versions ship in order: a PR of a later version is not merged (nor fixed/updated) until its version is current
    const ms = await milestoneOf(n);
    if (!current || ms !== current) {
      once(`hold-${pr.number}-${ms}-${current}`, () =>
        log("info", tag, `PR ${pr.url} is for ${ms ?? "no version"}, current version is ${current ?? "none"} → waiting`, n));
      continue;
    }
    // Cached future holds are cheap; permission to change a current PR must use fresh metadata.
    const currentIssue = await gh.getIssue(n);
    const liveMilestone = currentIssue.milestone?.title ?? null;
    msCache.set(n, { title: liveMilestone, at: Date.now() });
    if (!maintenanceAllowed(currentIssue, current)) continue;
    const rollup = pr.statusCheckRollup ?? [];
    eligible.set(n, {
      number: pr.number, headRefOid: pr.headRefOid, baseRefOid: pr.baseRefOid,
      pending: (!rollup.some(gh.isFailed) && rollup.some(gh.isPending)) ||
        (!rollup.length && Date.now() - (recentPush.get(n) ?? 0) < pushGraceMs()),
    });
    if (Date.now() - (recentPush.get(n) ?? 0) < pushGraceMs()) continue; // just pushed: checks still describe the old head

    if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
      jobs.push(maintenanceJob(n, "conflicts", pr, ctx));
      continue;
    }
    if (pr.mergeable === "UNKNOWN") continue; // GitHub is still computing

    const checks = pr.statusCheckRollup ?? [];
    if (checks.some(gh.isPending)) continue;
    // A retargeted child can show cancelled or red checks for its previous
    // base. Refresh through the existing claimed, compare-before-write path.
    const integration = isNonaTarget(config.repo) ? gh.integrationState(pr) : "verified";
    if (integration === "stale") {
      jobs.push(maintenanceJob(n, "update-branch", pr, ctx));
      continue;
    }
    const failed = checks.filter(gh.isFailed);
    if (failed.length && failed.every(gh.isCancelled)) {
      // cancelled is not a code failure (a human freed the runners, or a newer run took over): run CI again,
      // but not while a release build needs the runners
      if (await gh.releaseBuildRunning().catch(() => true)) {
        once(`cancel-wait-${pr.number}-${pr.headRefOid}`, () => log("info", tag, `PR ${pr.url}: CI was cancelled → re-running it after the release build`, n));
        continue;
      }
      if (!maintenanceAllowed(await gh.getIssue(n), await currentVersion())) continue;
      const k = await gh.rerunCancelled(pr.headRefOid).catch((e) => (log("warn", tag, `re-run failed: ${e.message}`, n), 0));
      if (k) log("info", tag, `PR ${pr.url}: CI was cancelled → re-ran ${k} workflow(s)`, n);
      recentPush.set(n, Date.now());
      continue;
    }
    if (checks.some(gh.isFailed)) {
      const attempts = await gh.countPRComments(pr.number, CI_MARK);
      // NONA_CI_FIX_ATTEMPTS=0 (default): never give up — the current version cannot ship until its PRs are green
      if (config.ciFixAttempts <= 0 || attempts < config.ciFixAttempts) {
        jobs.push(maintenanceJob(n, "ci-fix", pr, ctx, attempts + 1));
      } else {
        const issue = await gh.getIssue(n);
        if (!maintenanceAllowed(issue, await currentVersion())) continue;
        const notice = `ci-exhausted-${pr.number}-${pr.headRefOid}-${attempts}`;
        if (!notified.has(notice) && !(issue.labels ?? []).some((l) => l.name === labels.failed)) {
          log("warn", tag, `CI still failing after ${attempts} fix attempt(s) → giving up, PR ${pr.url} left open`, n);
          // Polling owns no worker status or labels. Preserve the delivered history.
          await gh.commentPR(pr.number, `🤖 nona gave up: CI still fails after ${attempts} fix attempts. Needs a human.`)
            .then(() => { notified.add(notice); }).catch(() => {});
        }
      }
      continue;
    }

    if (checks.length === 0) {
      once(`no-ci-${pr.number}-${pr.headRefOid}`, () => log("warn", tag, `PR ${pr.url} has no CI checks → waiting for validation`, n));
      continue;
    }
    if (pr.mergeStateStatus === "BEHIND") {
      jobs.push(maintenanceJob(n, "update-branch", pr, ctx));
      continue;
    }
    if (pr.mergeStateStatus === "BLOCKED") {
      once(`blocked-${pr.number}-${pr.headRefOid}`, () => log("warn", tag, `PR ${pr.url} is blocked by branch protection (required review?) — not merging`, n));
      continue;
    }
    if (integration !== "verified") {
      once(`integration-${pr.number}-${pr.headRefOid}-${pr.baseRefOid}`, () =>
        log("warn", tag, `PR ${pr.url} needs integrated validation against the current main SHA`, n));
      continue;
    }
    if (!config.autoMerge) continue; // repair/update permission never implies merge permission
    const outcomes = checks.map((check: any) => String(check.conclusion ?? check.state ?? "").toUpperCase());
    if (!gh.checksSucceeded(checks)) {
      once(`unverified-ci-${pr.number}-${pr.headRefOid}-${outcomes.join(",")}`, () => log("warn", tag, `PR ${pr.url} has no positive successful CI evidence or has unknown check outcomes → waiting`, n));
      continue;
    }
    try {
      await gh.mergePR(pr, ctx.base, async () => {
        const latestVersion = await currentVersion();
        if (ctx.signal.aborted || !maintenanceAllowed(await gh.getIssue(n), latestVersion))
          throw new Error("Issue eligibility changed before merge");
      });
      merged = true;
      log("info", tag, `✔ merged ${pr.url} (CI: ${checks.length ? `${checks.length} check(s) green` : "none"})`, n);
      // Merge activity is recorded by GitHub; no worker comment is owned by this poll.
    } catch (e: any) {
      once(`merge-${pr.number}-${pr.headRefOid}`, () => log("warn", tag, `merge failed: ${e.message}`, n));
    }
  }
  if (!isNonaTarget(config.repo) || ctx.base !== "main") return jobs;
  return refreshQueue.select(jobs, eligible, merged).map(job => job.kind === "update-branch"
    ? { ...job, run: () => refreshQueue.run(job.issue, job.run) }
    : job);
}

/** Fix a harness PR in place: resolve merge conflicts with base, or make failing CI pass. */
async function branchJob(n: number, kind: Job["kind"], pr: gh.PrInfo, ctx: JobCtx, attempt: number,
  onClaim: (claim: MaintenanceClaim) => void): Promise<void> {
  const ilog = forIssue(n);
  if (ctx.signal.aborted) throw new Error("PR maintenance cancelled before acquisition");
  const expectedHead = pr.headRefOid;
  const version = await currentVersion();
  const issue = await gh.getIssue(n);
  if (!maintenanceAllowed(issue, version)) return;
  const claim = new MaintenanceClaim(n, pr, ctx.base, currentVersion, baseHead);
  // Acquire at execution time, never when a job is only selected for a worker slot.
  if (ctx.signal.aborted) throw new Error("PR maintenance cancelled before acquisition");
  await claim.acquire();
  onClaim(claim);
  let ws: Workspace | undefined;
  let terminalAttempted = false;
  const guard = async () => {
    if (ctx.signal.aborted) throw new Error("PR maintenance cancelled");
    const fresh = await claim.assertOwned();
    if (ctx.signal.aborted) throw new Error("PR maintenance cancelled");
    return fresh;
  };
  const run = async (label: string, tier: Tier, prompt: string) => {
    await guard();
    setPhase(n, label, tier);
    const r = await runAgent({ issue: n, log: ilog, label, prompt, cwd: ws!.dir, model: MODEL[tier], mode: ctx.mode(), signal: ctx.signal });
    if (r.error === "cleanup_failed") throw new AgentCleanupError(r.text);
    await guard();
    if (r.stop) throw new StopError(r.stop, r.resetsAt);
    if (!r.ok) throw new Error(`${label} failed: ${r.text}`);
    return r;
  };
  const rules = `- This is a fresh worktree without node_modules: run \`npm ci\` before building or testing, and verify the fix locally before host publication.
- Stay inside this checkout: never create links or junctions to, install into, or modify files outside the current directory (in particular the harness's own node_modules). If node_modules is missing, run \`npm ci\` here.
- Keep resource use low: run only tests relevant to the change, at most ${config.testConcurrency} parallel workers; never the whole suite.
- Do not stage or commit; the harness owns the index and commit. Do NOT push and do NOT open a PR.`;
  try {
    await guard();
    setPhase(n, kind);
    if (kind === "update-branch") {
      const result = await claim.updateBranch(ctx.signal);
      await guard();
      if (result.updated && isNonaTarget(config.repo) && ctx.base === "main")
        refreshQueue.published(n, claim.baseAtAcquisition, result.head);
      // Coalesce repeated polls even when a concurrent refresh already landed.
      recentPush.set(n, Date.now());
      terminalAttempted = true;
      const note = result.updated ? `verified merge ${result.head}; waiting for CI` : `already up to date at ${result.head}; no API write`;
      await claim.finish(result.updated ? "done" : "released", `update-branch: ${note}. PR: ${pr.url}`, ctx.signal);
      ilog.info(`update-branch · ${note}`);
      return;
    }
    ws = await createWorkspace(n, ctx.base);
    await guard();
    if (await workspaceHead(ws) !== expectedHead) throw new Error("Prepared maintenance workspace does not match the captured PR head");
    if (kind === "conflicts") {
      ilog.info(`PR ${pr.url} conflicts with ${ctx.base} → merging ${ctx.base} in`);
      if (!(await mergeBaseInto(ws))) {
        await run("conflicts", "sonnet", `This branch (PR for issue #${n} "${issue.title}" in ${config.repo}) was merged with origin/${ctx.base} and has merge conflicts (see \`git status\`).
Resolve every conflict keeping the intent of BOTH sides (e.g. in a changelog keep all entries, in the right order). Remove all conflict markers and verify the resolved files. Do not stage or commit the merge: the harness will validate and stage the resolved contents and commit on the host.
${rules}`);
        await stageResolvedConflicts(ws);
        if (await hasConflicts(ws)) throw new Error("merge conflicts left unresolved");
      }
      await guard();
      await commitAll(ws, `nona: #${n} merge ${ctx.base}`, async () => { await guard(); });
    } else {
      const failing = (pr.statusCheckRollup ?? []).filter(gh.isFailed).map((c: any) => c.name ?? c.context).join(", ");
      const of = config.ciFixAttempts > 0 ? `/${config.ciFixAttempts}` : "";
      ilog.info(`PR ${pr.url}: CI failed (${failing}) → fix attempt ${attempt}${of}`);
      await gh.commentPR(pr.number, `${CI_MARK} (${failing}). Fix attempt ${attempt}${of}.`);
      const logs = await gh.failedChecksLog(pr);
      const earlier = attempt > 1
        ? `\n${attempt - 1} earlier fix attempt(s) on this branch did not make CI green — read \`git log\` of this branch first, do not repeat what they tried, and find the real cause (if the failure also happens on origin/${ctx.base}, fix it here anyway).\n`
        : "";
      await run(`ci-fix ${attempt}`, attempt === 1 ? "sonnet" : "opus", `CI fails on this branch (PR for issue #${n} "${issue.title}" in ${config.repo}). Failing checks: ${failing}.
${earlier}
Logs of the failed jobs (tail):
\`\`\`
${logs || "(no logs available — inspect the workflow files and reproduce locally)"}
\`\`\`

Find the cause and fix it on this branch. Reproduce with the narrowest command that covers the failing check.
${rules}`);
      await guard();
      await commitAll(ws, `nona: #${n} fix CI`, async () => { await guard(); });
    }
    const freshIssue = await guard();
    await pushWithVerifiedLabels(freshIssue, ws, async () => { await guard(); });
    const publishedHead = await workspaceHead(ws);
    claim.published(publishedHead);
    recentPush.set(n, Date.now());
    terminalAttempted = true;
    await claim.finish("done", `${kind}: pushed ${publishedHead}; waiting for CI. PR: ${pr.url}`);
    await removeWorkspace(ws, publishedHead, async () => {
      await claim.assertReleased();
      if (ctx.signal.aborted) throw new Error("PR maintenance cancelled before workspace removal");
    });
    ilog.info(`${kind} · pushed, waiting for CI`);
  } catch (error: any) {
    const note = `${error.message}${ws ? `; unpublished/uncertain work retained at ${ws.dir}; coordinator must explicitly preserve/resume it` : ""}`;
    ilog.warn(note);
    // Unknown ownership or failed delivery deliberately leaves the blocked label untouched.
    if (!terminalAttempted && !(error instanceof AgentCleanupError)) await claim.finish(ctx.signal.aborted ? "released" : "failed", note, kind === "update-branch" ? ctx.signal : undefined)
      .catch(e => ilog.warn(`maintenance terminal/claim cleanup unverified; no further label changes: ${e.message}`));
    error.message = note;
    throw error;
  }
}

// ---- releases -------------------------------------------------------------------------------

/** Lead time of every issue of a just-released version: logged, appended to leadtime.csv, posted on the release issue. */
async function reportLeadTime(tag: string, releasedAt: number, issues: gh.MilestoneIssue[], releaseIssue: number): Promise<void> {
  try {
    const lt = lead.leadTimes(issues, releasedAt);
    const file = lead.record(tag, releasedAt, lt);
    log("info", "release", `⏱ lead time ${lead.summary(tag, lt)}  (${file})`, releaseIssue);
    await gh.comment({ number: releaseIssue } as gh.Issue, lead.markdown(tag, releasedAt, lt)).catch(() => {});
  } catch (e) {
    log("warn", "release", `lead time for ${tag} not recorded: ${(e as Error).message}`, releaseIssue);
  }
}

function releaseBody(tag: string, prev: string | undefined, milestone: string): string {
  return `Prepare the release **${tag}**. Every other issue of version \`${milestone}\` is closed.

- Follow how the previous release was made${prev ? ` (\`git show --stat ${prev}\`, and the commit that prepared it)` : ""}, the changelog and AGENTS.md / CONTRIBUTING if present.
- Bump the version everywhere the project keeps it, move the unreleased changelog entries into a \`${tag}\` section dated today, and update docs that mention the current version.
- Do NOT create a git tag or a GitHub release: after this PR is merged the harness tags the merge commit \`${tag}\`, which starts the release workflow.`;
}

/**
 * Work only on the oldest unfinished version. Tagging starts publication; only verified publication
 * and closed issues permit final milestone closure and advancement on the next poll.
 */
export async function manageReleases(base: string): Promise<void> {
  const tags = await gh.listTags();
  const versions = orderedMilestones(await gh.listMilestones("all"), tags);
  for (const ms of versions) {
    const tag = tagFor(ms.title);
    const strict = requiresReleaseEvidence(ms.title);
    if (!strict && tags.includes(tag)) {
      if (ms.state === "open") await gh.closeMilestone(ms.number);
      continue;
    }
    const issues = await gh.issuesInMilestone(ms);
    verifyMilestoneMembers(ms, issues);
    if (issues.length === 0 && ms.state === "open" && !tags.includes(tag) && !isReleaseAnchor(ms.title)) continue;
    if (strict && tags.includes(tag)) {
      const status = await readReleaseStatus(tag);
      if (!status.complete || !(await milestoneWorkClosed(ms, issues))) {
        const why = status.complete ? "milestone has open work or unavailable completion evidence" : status.reason;
        once(`publish-wait-${tag}-${why}`, () => log("info", "release", `${tag}: waiting for release completion — ${why}`));
        return;
      }
      if (ms.state === "closed") continue;
      await gh.closeMilestone(ms.number);
      log("info", "release", `✔ ${tag} publication verified → closed version ${ms.title}`);
      const rel = issues.filter(isReleaseIssue).pop();
      if (rel) await reportLeadTime(tag, status.publishedAt!, issues.filter((i) => !isReleaseIssue(i)), rel.number);
      return;
    }
    await releaseVersion(ms, tag, issues, tags, base);
    return;
  }
}

async function releaseVersion(ms: gh.Milestone, tag: string, issues: gh.MilestoneIssue[], tags: string[], base: string): Promise<void> {
  {
    const rel = issues.filter(isReleaseIssue);
    const leftover = issues.filter((i) => !isReleaseIssue(i) && i.state === "OPEN");
    if (leftover.length) return; // a merged release PR never authorizes moving blockers out of its milestone

    if (rel.length === 0) {
      const prev = tags.map(parseVer).filter((v): v is Ver => !!v && cmp(v, parseVer(tag)!) < 0).sort(cmp).pop();
      const n = await gh.createIssue(`Release ${tag}`, releaseBody(tag, prev && fmt(prev), ms.title),
        releaseIssueLabels(), ms.title);
      log("info", "release", `all issues of ${ms.title} are closed → opened release issue #${n}`, n);
      return;
    }
    if (rel.some((i) => i.state === "OPEN")) return; // release PR in progress
    if (!(await milestoneWorkClosed(ms, issues))) {
      once(`tag-counters-${ms.number}-${ms.open_issues}-${ms.closed_issues}`, () => log("info", "release", `${tag}: not tagging until issue/PR membership and milestone counters verify zero open work`));
      return;
    }

    if (await remoteTagExists(tag)) {
      log("info", "release", `${tag} already exists → waiting to verify publication`);
      return;
    }
    const last = rel[rel.length - 1];
    const sha = (await gh.closingMergeCommit(last.number, base)) ?? (await gh.verifiedReleaseHead(last.number, ms, base));
    if (!sha) {
      once(`nosha-${ms.number}`, () => log("warn", "release", `release issue #${last.number} lacks a merged release PR or verified no-change SHA; holding ${tag}`, last.number));
      return;
    }
    await tagAndPush(tag, sha, `Release ${tag}`, base);
    await gh.comment({ number: last.number } as gh.Issue, `🤖 nona tagged \`${tag}\` at ${sha.slice(0, 7)}. Version \`${ms.title}\` remains current until the published release, exact tag workflow and required uploads are verified and the milestone is closed.`).catch(() => {});
    log("info", "release", `🚀 tagged ${tag} at ${sha.slice(0, 7)}; waiting for verified publication`, last.number);
  }
}
