import { workerRules } from "./worker-rules.js";
import { isNonaTarget } from "./nona-target.js";
import { RefreshQueue, type RefreshCandidate } from "./refresh-queue.js";
import { releaseMemo } from "./throughput.js";
import { runAgent, type AuthMode } from "./agent.js";
import { AgentCleanupError } from "./agent-process.js";
import { config, labels } from "./config.js";
import {
  assertWorkspaceAvailable, baseHead, commitAll, createWorkspace, hasConflicts, mergeBaseInto, remoteTagExists, removeWorkspace, stageResolvedConflicts, tagAndPush, workspaceHead, type Workspace,
} from "./git.js";
import * as gh from "./github.js";
import { pushWithVerifiedLabels } from "./publication.js";
import * as lead from "./leadtime.js";
import { forIssue, log, setPhase, type IssueLog } from "./log.js";
import { MODEL, type Tier } from "./models.js";
import { StopError } from "./pipeline.js";
import { readReleaseStatus, type ReleaseStatus } from "./release-status.js";
import { linkedEvidence, MaintenanceClaim, unclaimedMaintenanceIssue } from "./maintenance.js";
import type { TaskState } from "./dashboard.js";
import type { ReleaseScope } from "./dashboard-progress.js";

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
  const tagged = new Set(tags.map(fmt));
  const taken = new Set([...all.map((m) => tagFor(m.title)), ...tagged]);
  const lastTag = tags[tags.length - 1] ?? [0, 0, 0];
  let gap: Ver = [lastTag[0], lastTag[1] + 1, 0];
  while (taken.has(fmt(gap))) gap = [gap[0], gap[1] + 1, 0];

  if (!title) {
    const open = all
      .filter((m) => m.state === "open" && parseVer(m.title))
      .sort((a, b) => cmp(parseVer(a.title)!, parseVer(b.title)!));
    for (const m of open) {
      if (cmp(parseVer(m.title)!, gap) > 0) break; // a free version comes first
      if (frozen.has(m.title) || tagged.has(tagFor(m.title))) continue;
      const issues = await gh.issuesInMilestone(m);
      if (issues.some(isReleaseIssue)) continue;
      // GitHub lists lag behind edits, so also count what we assigned ourselves
      const members = new Set([...issues.map((i) => i.number), ...(assigned.get(m.title) ?? [])]);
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

/** Closing an issue and delivering its terminal comment/removing its claim are separate writes. */
function claimHeld(issue: gh.MilestoneIssue, historical = false): boolean {
  return !Array.isArray(issue.labels) || issue.labels.some(l =>
    !l?.name || l.name === labels.wip || (!historical && !!config.claimLabel && l.name === config.claimLabel));
}

function unfinished(issue: gh.MilestoneIssue): boolean {
  return issue.state !== "CLOSED" || claimHeld(issue);
}

/** Completion additionally needs an explicit REST check that includes both issues and PRs. */
async function milestoneWorkClosed(ms: gh.Milestone, issues: gh.MilestoneIssue[], publication?: ReleaseStatus): Promise<boolean> {
  // A legacy manual claim on a closed issue cannot reopen published history.
  // WIP, missing labels and all claims during tagging or closure still block.
  const historical = ms.state === "closed" && publication?.complete === true;
  if (ms.open_issues !== 0 || !Number.isSafeInteger(ms.closed_issues) || ms.closed_issues < 0 ||
    issues.some(i => i.state !== "CLOSED" || claimHeld(i, historical))) return false;
  try {
    return await gh.milestoneHasNoOpenMembers(ms.number);
  } catch (e: any) {
    once(`open-members-unavailable-${ms.number}`, () => log("warn", "release", `${ms.title}: open issue/PR membership is unavailable; holding completion (${e.message})`));
    return false;
  }
}

interface CurrentRelease {
  version?: string;
  reason?: string;
  scope?: ReleaseScope;
}
let currentRead: Promise<CurrentRelease> | undefined;

/**
 * Share a concurrent release-order read among workers and the poller. Once the
 * observation finishes, the next guard starts a fresh read, including failures.
 */
export async function currentVersion(observe?: (version: string | undefined, reason?: string, scope?: ReleaseScope) => void): Promise<string | undefined> {
  if (!currentRead) currentRead = inspectCurrentVersion().finally(() => { currentRead = undefined; });
  const result = await currentRead;
  observe?.(result.version, result.reason, result.scope);
  return result.version;
}

/** Allow branch implementation and repairs in the next N open versions.
 * Release preparation, merges and publishing still use currentVersion().
 */
export async function workAheadVersions(current: string | undefined): Promise<string[]> {
  const version = current && parseVer(current);
  if (!version || !Number.isSafeInteger(config.workAhead) || config.workAhead <= 0) return [];
  return (await gh.listMilestones("open"))
    .filter(m => m.state === "open" && parseVer(m.title) && cmp(parseVer(m.title)!, version) > 0)
    .sort((a, b) => cmp(parseVer(a.title)!, parseVer(b.title)!))
    .slice(0, config.workAhead).map(m => m.title);
}

function releaseScope(m: gh.Milestone, issues: gh.MilestoneIssue[]): ReleaseScope {
  return {
    number: m.number, version: m.title, closed: m.state === "closed", openMembers: m.open_issues,
    members: issues.map(i => ({ number: i.number, title: i.title, state: i.state, stateReason: i.stateReason,
      labels: i.labels.map(l => l.name), release: isReleaseIssue(i) })),
  };
}

/** Read the complete membership of each advance milestone for the monitor only.
 * A failed version is omitted so its previous snapshot can be marked stale independently.
 */
export async function dashboardReleaseScopes(versions: string[]): Promise<ReleaseScope[]> {
  if (!versions.length) return [];
  const milestones = await gh.listMilestones("all");
  const reads = await Promise.allSettled(versions.map(async version => {
    const milestone = milestones.find(m => m.title === version);
    if (!milestone) throw new Error("Milestone unavailable");
    const issues = await gh.issuesInMilestone(milestone);
    verifyMilestoneMembers(milestone, issues);
    return releaseScope(milestone, issues);
  }));
  return reads.flatMap(read => read.status === "fulfilled" ? [read.value] : []);
}

// Prefetch evidence for small groups of already closed milestones. Decisions still
// consume each result in order, including unavailable evidence and missing members.
function prefetchHistory(milestones: gh.Milestone[], tags: Set<string>) {
  const closed = milestones.filter(m => m.state === "closed" && parseVer(m.title) &&
    requiresReleaseEvidence(m.title) && tags.has(tagFor(m.title))).sort((a,b) => cmp(parseVer(a.title)!,parseVer(b.title)!));
  const reads = new Map<gh.Milestone, ReturnType<typeof readReleaseStatus>>();
  // Scope speculative reads to this scan. A later rejection must neither
  // escape unhandled nor override the first unfinished release.
  const members = new Map<gh.Milestone, Promise<() => gh.MilestoneIssue[]>>();
  function start(m: gh.Milestone) {
    if (m.state === "closed" && !reads.has(m)) {
      const index = closed.indexOf(m);
      if (index >= 0) for (const item of closed.slice(index, index + 3)) {
        reads.set(item, readReleaseStatus(tagFor(item.title)));
        if (isNonaTarget(config.repo)) {
          members.set(item, gh.issuesInMilestone(item).then(
            issues => () => issues, error => () => { throw error; },
          ));
        }
      }
    }
  }
  return {
    async issues(m: gh.Milestone) {
      if (isNonaTarget(config.repo)) start(m);
      const pending = members.get(m);
      return pending ? (await pending)() : gh.issuesInMilestone(m);
    },
    status(m: gh.Milestone) {
      start(m);
      return reads.get(m) ?? readReleaseStatus(tagFor(m.title));
    },
  };
}

/** The oldest unfinished version, including prematurely closed milestones at the enforcement floor. */
async function inspectCurrentVersion(): Promise<CurrentRelease> {
  const [listed, milestones] = await Promise.all([gh.listTags(), gh.listMilestones("all")]);
  const tags = new Set(listed);
  const versions = orderedMilestones(milestones, tags);
  const evidence = prefetchHistory(milestones, tags);
  for (const m of versions) {
    const strict = requiresReleaseEvidence(m.title);
    const tagged = tags.has(tagFor(m.title));
    if (!strict && tagged) continue; // historical compatibility before the explicit floor
    const [issues, status] = await Promise.all([evidence.issues(m),
      strict && tagged ? evidence.status(m) : undefined]);
    verifyMilestoneMembers(m, issues);
    if (issues.length === 0 && !assigned.has(m.title) && m.state === "open" && !tagged && !isReleaseAnchor(m.title)) continue;
    const scope = releaseScope(m, issues);
    if (status) {
      if (status.complete && m.state === "closed" && (await milestoneWorkClosed(m, issues, status))) continue;
      const why = status.complete ? "milestone closure, member states or counters are not verified" : status.reason;
      once(`release-wait-${m.title}-${why}`, () => log("info", "versions", `${m.title} remains current: ${why}`));
      return { version: m.title, scope, reason: why.startsWith("release evidence is unavailable:") ? "Release evidence is unavailable; see controller log" : why };
    } else {
      const open = issues.filter(i => i.state === "OPEN" && !isReleaseIssue(i));
      return { version: m.title, scope, reason: open.length ? `${open.length} implementation issue(s) remain open` : "Release preparation or publication pending" };
    }
  }
  return {};
}

/** Milestone of an issue, cached for a few minutes (one lookup per PR per poll would be too many). */
const msCache = new Map<number, { title: string | null; at: number }>();

/**
 * Versions ship in order, so every open issue of the current version must get done. Issues there
 * without the harness label are adopted (trusted author, nobody on it). Claimed issues remain
 * blockers regardless of age; completing the release never authorizes moving another worker's work.
 */
export async function tendCurrentVersion(current: string): Promise<void> {
  if (!config.adoptVersionIssues) return;
  const trusted = await gh.trustedUsers();
  const members = (await gh.issuesInMilestone(current)).filter((i) => !isReleaseIssue(i));
  for (const i of members) {
    if (i.state !== "OPEN") continue;
    const retry = i.labels.some(l => l.name === labels.failed);
    if (!retry && i.labels.some(l => l.name === config.label)) continue;
    const m = await gh.issueMeta(i.number);
    const tag = `#${i.number}`;
    if (!canQueue(m, current, retry)) {
      once(`held-${i.number}-${current}`, () => log("info", "versions", `${tag} is claimed or no longer eligible in ${current}. Keeping its labels.`, i.number));
      continue;
    }
    if (retry) {
      await retryFailed(i.number, current);
      continue;
    }
    if (!trusted.has(m.author)) {
      once(`adopt-untrusted-${i.number}`, () => log("warn", "versions", `${tag} in ${current} is by ${m.author}, not trusted → not adopting`, i.number));
      continue;
    }
    await gh.addLabel(i.number, config.label);
    await gh.comment({ number: i.number } as gh.Issue, `🤖 nona: this issue is in the current version \`${current}\` and nobody is on it, so the harness takes it (label \`${config.label}\`). Versions ship in order.`).catch(() => {});
    log("info", "versions", `${tag} adopted: open in current version ${current} with nobody on it`, i.number);
  }
}

function canQueue(issue: gh.IssueMeta, current: string, retry: boolean): boolean {
  if (issue.isPR || issue.state !== "OPEN" || issue.milestone !== current || issue.assignees.length ||
      issue.labels.some(name => [labels.wip, labels.done, labels.release, config.claimLabel].includes(name)) ||
      isReleaseIssue({ title: issue.title })) return false;
  const queued = issue.labels.includes(config.label), failed = issue.labels.includes(labels.failed);
  return retry ? queued && failed : !queued && !failed;
}

const RETRY_MARK = "🤖 nona: retrying";

/**
 * A failed issue of the current version blocks its release, so it goes back to the queue (up to
 * NONA_VERSION_RETRIES times). Its pushed branch is kept: the next run continues from it.
 */
async function retryFailed(n: number, current: string): Promise<void> {
  try { await assertWorkspaceAvailable(n); }
  catch (error: any) {
    once(`retry-held-${n}`, () => log("warn", "versions", `#${n} retry held: ${error.message}`, n));
    return;
  }
  const tries = await gh.countPRComments(n, RETRY_MARK);
  if (!Number.isSafeInteger(tries) || tries < 0) throw new Error(`Invalid retry count for #${n}`);
  if (tries >= config.versionRetries) {
    once(`retry-max-${n}`, () => log("warn", "versions", `#${n} failed ${tries + 1} times and blocks ${current} — needs a human (remove ${labels.failed} to try again)`, n));
    return;
  }
  await gh.comment({ number: n } as gh.Issue, `${RETRY_MARK} (${tries + 1}/${config.versionRetries}): this issue blocks the release of \`${current}\`, so the harness tries again, continuing from the pushed branch.`);
  if (!canQueue(await gh.issueMeta(n), current, true)) return;
  await gh.setLabels(n, [], [labels.failed]);
  log("info", "versions", `#${n} failed but blocks ${current} → retry ${tries + 1}/${config.versionRetries}`, n);
}

/** A release issue may only be worked on once every other issue of its version is closed. */
export async function releaseGate(issue: gh.Issue, ilog: IssueLog, held?: (reason: string) => void): Promise<boolean> {
  if (!isReleaseIssue(issue)) return true;
  const title = await ensureMilestone(issue, ilog);
  const others = (await gh.issuesInMilestone(title, true)).filter(i => i.number !== issue.number && unfinished(i));
  // A resumed release may already have its own PR. GitHub numbers issues and PRs
  // in one sequence, and findOpenPR verifies the repository and both branches.
  let ownPR = false;
  if (others.length === 1 && others[0].state === "OPEN" && !claimHeld(others[0])) {
    const url = await gh.findOpenPR(`nona/issue-${issue.number}`, config.baseBranch || await gh.defaultBranch());
    ownPR = !!url && url.replace(/\/$/, "").endsWith(`/pull/${others[0].number}`);
  }
  if (others.length && !ownPR) {
    held?.("Waiting for issues, PRs or active claims on " + others.map(i => "#" + i.number).join(", "));
    return false;
  }
  try {
    const required = releaseIssueLabels();
    await gh.ensureIssueMetadata(issue.number, required, title, "dispatch");
    // Keep the selection's title, body and other labels pinned. Only the required
    // additions verified by this repair may become inputs to ordinary claiming.
    const prior = issue.labels ?? [];
    issue.labels = [...prior, ...required.filter(name => !prior.some(l => l.name === name)).map(name => ({ name }))];
    return true;
  } catch (error: any) {
    held?.("Release issue metadata could not be verified");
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
  onPressure?: () => void;
  advanceVersion?: string;
  base: string;
  mode: () => AuthMode;
  signal: AbortSignal;
  observePR?: (pr: gh.PrInfo, issue: number | undefined, state: TaskState, reason: string) => void;
}

export interface Job {
  ahead?: boolean;
  issue: number;
  kind: "conflicts" | "ci-fix" | "update-branch" | "retry-ci";
  run: () => Promise<void>;
  heartbeat: (phase: string) => Promise<void>;
}

/** Ordinary guards reject every claim; only a job's exact owned protocol can recognize its own. */
function maintenanceAllowed(issue: gh.Issue, current: string | undefined, held?: (reason: string) => void): boolean {
  if (unclaimedMaintenanceIssue(issue, current)) return true;
  const reason = !current || issue.milestone?.title !== current ? "version changed" :
    typeof issue.state !== "string" || issue.state.toUpperCase() !== "OPEN" ? "issue is closed or its state is unknown" :
    !Array.isArray(issue.assignees) || issue.assignees.length > 0 ? "issue is assigned or assignee metadata is unknown" :
    !Array.isArray(issue.labels) || !issue.labels.every(label => typeof label?.name === "string") ? "label metadata is unknown" :
    issue.labels.some(label => label.name === labels.wip || (!!config.claimLabel && label.name === config.claimLabel)) ? "issue is claimed by a worker" : null;
  if (!reason) return true;
  held?.(reason);
  once(`maintenance-owner-${issue.number}-${reason}`, () =>
    log("info", `#${issue.number}`, `PR maintenance held: ${reason}; worker state is preserved`, issue.number));
  return false;
}

function maintenanceJob(n: number, kind: Job["kind"], pr: gh.PrInfo, ctx: JobCtx, attempt = 1): Job {
  let owned: { controller: AbortController; claim?: MaintenanceClaim; active: boolean } | undefined;
  return {
    issue: n, kind, ahead: !!ctx.advanceVersion,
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
export async function maintainPRs(busy: (n: number) => boolean, ctx: JobCtx,
  selection?: { current: string | undefined }): Promise<Job[]> {
  const jobs: Job[] = [];
  const eligible = new Map<number, RefreshCandidate>();
  const evidence = new Map<number, gh.PrInfo>();
  let merged = false;
  const current = selection ? selection.current : await currentVersion();
  if (!current || ctx.signal.aborted) return [];
  const ahead = isNonaTarget(config.repo) && config.workAhead > 0 ?
    await workAheadVersions(current).catch(() => []) : [];
  const future: Job[] = [];
  const observed = new Map<number, gh.PrInfo>();
  const urgent = new Set<number>();
  let pressure = false;
  for (const pr of await gh.listHarnessPRs(ctx.base, pr => ctx.observePR?.(
    pr, undefined, pr.isDraft ? "blocked" : "waiting", pr.isDraft ? "Draft PR requires review" : "PR is outside automatic harness maintenance",
  ))) {
    if (ctx.signal.aborted) return [];
    const n = Number(pr.headRefName.split("-").pop());
    observed.set(n, pr);
    const tag = `#${n}`;
    const observe = (state: TaskState, reason: string) => ctx.observePR?.(pr, n, state, reason);
    const observePendingCI = (waiting: string) => {
      const checks = pr.statusCheckRollup ?? [];
      const pending = checks.filter(gh.isPending).length;
      if (!pending) return false;
      const failed = checks.filter(check => gh.isFailed(check) && !gh.isCancelled(check)).length;
      if (failed) observe("blocked", `CI has ${failed} failed and ${pending} pending checks. Waiting for results before retry or repair`);
      else observe("waiting", waiting);
      return true;
    };
    const queueFailedJobRetry = async (queue: Job[], jobCtx: JobCtx): Promise<boolean> => {
      if (!(pr.statusCheckRollup ?? []).some(check => gh.isFailed(check) && !gh.isCancelled(check))) return false;
      try {
        if (!(await gh.failedJobRetryPlan(pr)).length) return false;
        queue.push(maintenanceJob(n, "retry-ci", pr, jobCtx));
        observe("queued", "Failed hosted jobs awaiting targeted retry");
      } catch (error: any) {
        observe("waiting", "Failed-job inventory unavailable; retrying next poll");
        log("warn", tag, `Unable to read the failed jobs: ${error.message}`, n);
      }
      return true;
    };
    if (busy(n)) { observe("running", "Issue already has a local worker"); continue; }
    if (pr.incompleteChecks) {
      observe("blocked", "Incomplete check inventory. Retrying on the next poll");
      pressure = true;
      continue;
    }
    // Hosted evidence prohibits promotion and merging. A conflict or broken CI
    // can prevent the evidence from being collected in the first place.
    if (pr.evidencePending && (!isNonaTarget(config.repo) || ctx.base !== "main" || !linkedEvidence(pr, n))) {
      observe("blocked", "Hosted evidence PR requires verified issue linkage");
      continue;
    }
    if (pr.isDraft && !pr.evidencePending) { observe("blocked", "Draft PR requires review"); continue; }
    // Only a hold may come from cache. One fresh read supplies all selection facts.
    const cached = msCache.get(n);
    if (cached && cached.title !== current && !ahead.includes(cached.title ?? "") && Date.now() - cached.at < 5 * 60_000) {
      observe("waiting", `Waiting for current release ${current}`);
      continue;
    }
    const currentIssue = await gh.getIssue(n);
    const ms = currentIssue.milestone?.title ?? null;
    msCache.set(n, { title: ms, at: Date.now() });
    if (pr.evidencePending && (ms !== current || !advanceIssue(currentIssue))) {
      observe("blocked", "Evidence repair requires a completed implementation in the current queue");
      continue;
    }
    // Separate branch-only path. No speculative work can reach merge or release handling.
    if (ms && ms !== current && ahead.includes(ms)) {
      const checks = pr.statusCheckRollup ?? [];
      if (!advanceIssue(currentIssue) || !maintenanceAllowed(currentIssue, ms) || !(await gh.isAuthorized(currentIssue, false)).ok) {
        observe("blocked", "Advance maintenance requires an authorized, unclaimed implementation");
        continue;
      }
      if (Date.now() - (recentPush.get(n) ?? 0) < pushGraceMs()) {
        observe("waiting", "Waiting for advance CI");
        continue;
      }
      const next = { ...ctx, advanceVersion: ms };
      if (pr.mergeable === "MERGEABLE" && !["DIRTY", "BEHIND"].includes(pr.mergeStateStatus) &&
        gh.integrationState(pr) !== "stale" && await queueFailedJobRetry(future, next)) continue;
      if (observePendingCI("Waiting for advance CI")) continue;
      const failed = checks.filter(gh.isFailed);
      if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY")
        future.push(maintenanceJob(n, "conflicts", pr, next));
      else if (pr.mergeable === "MERGEABLE") {
        if (pr.mergeStateStatus === "BEHIND" || gh.integrationState(pr) === "stale")
          future.push(maintenanceJob(n, "update-branch", pr, next));
        else if (failed.length && failed.every(gh.isCancelled))
          future.push(maintenanceJob(n, "retry-ci", pr, next));
        else if (failed.length) {
          const attempts = await gh.countPRComments(pr.number, CI_MARK);
          if (config.ciFixAttempts <= 0 || attempts < config.ciFixAttempts)
            future.push(maintenanceJob(n, "ci-fix", pr, next, attempts + 1));
        }
      }
      observe("waiting", future.some(job => job.issue === n) ? "Advance repair waits for release priority and capacity" :
        "Merge waits for current release " + current);
      continue;
    }
    if (ms !== current) {
      observe("waiting", `Waiting for current release ${current}`);
      once(`hold-${pr.number}-${ms}-${current}`, () =>
        log("info", tag, `PR ${pr.url} is for ${ms ?? "no version"}, current version is ${current} → waiting`, n));
      continue;
    }
    if (!pr.statusCheckRollup?.length || pr.statusCheckRollup.some(c => gh.isPending(c) || gh.isFailed(c))) pressure = true;
    if (!maintenanceAllowed(currentIssue, current, reason => observe("blocked", "Maintenance held: " + reason))) {
      continue;
    }
    if (!(await gh.isAuthorized(currentIssue, false)).ok) {
      observe("blocked", "Issue author or maintainer approval could not be verified");
      continue;
    }
    if (/^P0\b/i.test(currentIssue.title)) urgent.add(n);
    const rollup = pr.statusCheckRollup ?? [];
    eligible.set(n, {
      number: pr.number, headRefOid: pr.headRefOid, baseRefOid: pr.baseRefOid,
      pending: (!rollup.some(gh.isFailed) && rollup.some(gh.isPending)) ||
        (!rollup.length && Date.now() - (recentPush.get(n) ?? 0) < pushGraceMs()),
    });
    if (Date.now() - (recentPush.get(n) ?? 0) < pushGraceMs()) {
      observe("waiting", "Waiting for checks on the newly pushed head");
      continue;
    }

    if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
      observe("queued", "Merge conflict repair awaiting a worker slot");
      jobs.push(maintenanceJob(n, "conflicts", pr, ctx));
      continue;
    }
    if (pr.mergeable === "UNKNOWN") { observe("waiting", "GitHub is computing mergeability"); continue; }

    const checks = pr.statusCheckRollup ?? [];
    if (pr.evidencePending && !checks.some(gh.isFailed)) {
      if (!checks.length) observe("waiting", "Waiting for hosted evidence on this head");
      else if (checks.some(gh.isPending)) observe("waiting", "Collecting hosted evidence");
      else if (pr.isDraft === false && pr.mergeable === "MERGEABLE" && pr.baseRefName === "main" &&
        pr.baseRefOid && pr.baseRefOid !== "0".repeat(40) &&
        ["CLEAN", "HAS_HOOKS"].includes(pr.mergeStateStatus) && gh.checksSucceeded(checks) &&
        gh.integrationState(pr) === "verified") {
        // A green integration can agree with stale PR comparison metadata.
        // Never send an evidence handoff through readiness or automatic merge.
        evidence.set(n, pr);
        observe("waiting", "Hosted evidence comparison waits for current branch updates");
      } else observe("blocked", "Inspect hosted results and complete final evidence review");
      continue;
    }
    // A retargeted child can show cancelled or red checks for its previous
    // base. Refresh an explicitly behind branch or stale integration result
    // before waiting for obsolete checks, using the existing owned update path.
    const integration = isNonaTarget(config.repo) ? gh.integrationState(pr) : "verified";
    if (pr.mergeStateStatus === "BEHIND" || integration === "stale") {
      observe("queued", pr.mergeStateStatus === "BEHIND" ? "Branch is behind base; update awaiting a worker slot" :
        "Integration result targets an older base; branch update queued");
      jobs.push(maintenanceJob(n, "update-branch", pr, ctx));
      continue;
    }
    // Once a failed workflow has finished, retry its individual failed jobs
    // even when independent workflows on this PR are still running.
    if (await queueFailedJobRetry(jobs, ctx)) continue;
    if (observePendingCI("Hosted CI is queued or running")) continue;
    const failed = checks.filter(gh.isFailed);
    if (failed.length && failed.every(gh.isCancelled)) {
      // cancelled is not a code failure (a human freed the runners, or a newer run took over): run CI again,
      // but not while a release build needs the runners
      if (await gh.releaseBuildRunning().catch(() => true)) {
        observe("waiting", "Cancelled CI waits for release build");
        once(`cancel-wait-${pr.number}-${pr.headRefOid}`, () => log("info", tag, `PR ${pr.url}: CI was cancelled → re-running it after the release build`, n));
        continue;
      }
      jobs.push(maintenanceJob(n, "retry-ci", pr, ctx));
      observe("queued", "Cancelled checks awaiting a retry");
      continue;
    }
    if (failed.length) {
      const attempts = await gh.countPRComments(pr.number, CI_MARK);
      // NONA_CI_FIX_ATTEMPTS=0 (default): never give up — the current version cannot ship until its PRs are green
      if (config.ciFixAttempts <= 0 || attempts < config.ciFixAttempts) {
        observe("queued", "Failed CI repair awaiting a worker slot");
        jobs.push(maintenanceJob(n, "ci-fix", pr, ctx, attempts + 1));
      } else {
        observe("blocked", "CI repair attempt limit reached");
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

    // Evidence repairs never reach automatic readiness or merging.
    if (pr.evidencePending) { observe("blocked", "Final evidence review required"); continue; }
    if (checks.length === 0) {
      observe("waiting", "No CI results for the current head");
      once(`no-ci-${pr.number}-${pr.headRefOid}`, () => log("warn", tag, `PR ${pr.url} has no CI checks → waiting for validation`, n));
      continue;
    }
    if (pr.mergeStateStatus === "BLOCKED") {
      observe("blocked", "GitHub branch protection prevents merge");
      once(`blocked-${pr.number}-${pr.headRefOid}`, () => log("warn", tag, `PR ${pr.url} is blocked by branch protection (required review?) — not merging`, n));
      continue;
    }
    if (integration !== "verified") {
      observe("waiting", "Required integrated validation against current main is missing");
      once(`integration-${pr.number}-${pr.headRefOid}-${pr.baseRefOid}`, () =>
        log("warn", tag, `PR ${pr.url} needs integrated validation against the current main SHA`, n));
      continue;
    }
    if (!config.autoMerge) { observe("waiting", "Automatic merging disabled"); continue; }
    const outcomes = checks.map((check: any) => String(check.conclusion ?? check.state ?? "").toUpperCase());
    if (!gh.checksSucceeded(checks)) {
      observe("waiting", "CI has no positive successful evidence or has unknown outcomes");
      once(`unverified-ci-${pr.number}-${pr.headRefOid}-${outcomes.join(",")}`, () => log("warn", tag, `PR ${pr.url} has no positive successful CI evidence or has unknown check outcomes → waiting`, n));
      continue;
    }
    try {
      observe("ready", "Checks passed; verifying merge eligibility");
      await gh.mergePR(pr, ctx.base, async () => {
        const latestVersion = await currentVersion();
        const fresh = await gh.getIssue(n);
        if (latestVersion !== current || !maintenanceAllowed(fresh, latestVersion) ||
            !(await gh.isAuthorized(fresh, false)).ok || ctx.signal.aborted)
          throw new Error("Issue eligibility changed before merge");
      }, current);
      merged = true;
      log("info", tag, `✔ merged ${pr.url} (CI: ${checks.length ? `${checks.length} check(s) green` : "none"})`, n);
      observe("waiting", "Merged; awaiting GitHub inventory refresh");
      // Merge activity is recorded by GitHub; no worker comment is owned by this poll.
    } catch (e: any) {
      if (isNonaTarget(config.repo) && ctx.base === "main" && e instanceof gh.StaleIntegrationError) {
        observe("queued", "Live main changed since integration; branch update queued");
        jobs.push(maintenanceJob(n, "update-branch", pr, ctx));
        continue;
      }
      observe("blocked", "Merge failed or eligibility changed; awaiting next poll");
      once(`merge-${pr.number}-${pr.headRefOid}`, () => log("warn", tag, `merge failed: ${e.message}`, n));
    }
  }
  if (ctx.signal.aborted) return [];
  // One live read per poll. A branch refresh invalidates hosted results, so
  // defer to ordinary updates and use the same owned, paced API path.
  if (evidence.size && !merged && !jobs.some(j => j.kind === "update-branch")) {
    const tip = await baseHead(ctx.base).catch(() => undefined);
    if (ctx.signal.aborted) return [];
    for (const [n, pr] of evidence) {
      if (!tip || !/^[a-f0-9]{40}$/.test(tip) || tip === "0".repeat(40)) {
        ctx.observePR?.(pr, n, "waiting", "Live main unavailable; retrying evidence comparison next poll");
      } else if (tip === pr.baseRefOid) {
        ctx.observePR?.(pr, n, "blocked", "Inspect hosted results and complete final evidence review");
      } else {
        ctx.observePR?.(pr, n, "waiting", "Hosted evidence targets older main; waiting for branch refresh");
        jobs.push(maintenanceJob(n, "update-branch", pr, ctx));
      }
    }
  }
  if (jobs.length || pressure) ctx.onPressure?.();
  else if (future.length && !await gh.priorityBuildRunning().catch(() => true)) jobs.push(...future);
  if (jobs.length && !config.claimLabel) {
    once("missing-claim-label", () => log("warn", "maintenance", "PR repair and branch updates require a distinct NONA_CLAIM_LABEL"));
    for (const job of jobs) ctx.observePR?.(observed.get(job.issue)!, job.issue, "blocked", "Maintenance claim label is missing");
    return [];
  }
  // A retained attempt may need an operator for days. It must not repeatedly
  // consume the only slot or create fresh blocked claims on every poll.
  const ready: Job[] = [];
  for (const job of jobs) {
    if (job.kind === "conflicts" || job.kind === "ci-fix") {
      try { await assertWorkspaceAvailable(job.issue); }
      catch (error: any) {
        ctx.observePR?.(observed.get(job.issue)!, job.issue, "blocked", "Retained or unavailable workspace requires operator review");
        once(`workspace-held-${job.issue}`, () =>
          log("warn", "maintenance", `#${job.issue} held before claiming: ${error.message}`, job.issue));
        continue;
      }
    }
    ready.push(job);
  }
  if (!isNonaTarget(config.repo) || ctx.base !== "main") return ready;
  const selected = refreshQueue.select(ready.filter(job => !job.ahead), eligible, merged).map(job => job.kind === "update-branch"
    ? { ...job, run: () => refreshQueue.run(job.issue, job.run) }
    : job);
  selected.sort((a, b) => Number(urgent.has(b.issue)) - Number(urgent.has(a.issue)));
  for (const job of selected) {
    const pr = evidence.get(job.issue);
    if (pr) ctx.observePR?.(pr, job.issue, "queued", "Hosted evidence targets older main; branch update queued");
  }
  return selected.concat(ready.filter(job => job.ahead));
}

function advanceIssue(issue: gh.Issue) {
  return !isReleaseIssue(issue) && [config.label, labels.done].every(name => issue.labels?.some(l => l.name === name)) &&
    !issue.labels?.some(l => l.name === labels.failed);
}

/** Fix a harness PR in place: resolve merge conflicts with base, or make failing CI pass. */
async function branchJob(n: number, kind: Job["kind"], pr: gh.PrInfo, ctx: JobCtx, attempt: number,
  onClaim: (claim: MaintenanceClaim) => void): Promise<void> {
  const ilog = forIssue(n);
  if (ctx.signal.aborted) throw new Error("PR maintenance cancelled before acquisition");
  const expectedHead = pr.headRefOid;
  // Only reuse the release order for this branch job's short bursts of
  // ownership checks. Head, base, issue and claim reads always remain live.
  // Merge, tagging and milestone closure never consult this memo.
  const branchVersion = releaseMemo();
  const eligibleVersion = async () => {
    const live = await branchVersion(() => currentVersion());
    if (!ctx.advanceVersion) return live;
    if (!isNonaTarget(config.repo) || !(await workAheadVersions(live)).includes(ctx.advanceVersion)) return undefined;
    return ctx.advanceVersion;
  };
  const version = await eligibleVersion();
  const issue = await gh.getIssue(n);
  if (!maintenanceAllowed(issue, version)) return;
  const auth = await gh.isAuthorized(issue, false);
  if (!auth.ok || ((ctx.advanceVersion || pr.evidencePending) && !advanceIssue(issue)) ||
      (ctx.advanceVersion && await gh.priorityBuildRunning())) return;
  const claim = new MaintenanceClaim(n, pr, ctx.base, eligibleVersion, baseHead,
    ctx.advanceVersion || pr.evidencePending ? advanceIssue : undefined, auth.approval);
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
    setPhase(n, "verifying agent result");
    if (r.error === "cleanup_failed") throw new AgentCleanupError(r.text);
    await guard();
    if (r.stop) throw new StopError(r.stop, r.resetsAt);
    if (!r.ok) throw new Error(`${label} failed: ${r.text}`);
    return r;
  };
  const rules = workerRules("maintenance");
  try {
    setPhase(n, "verifying claim");
    await guard();
    if (kind === "retry-ci") {
      const failed = (pr.statusCheckRollup ?? []).filter(gh.isFailed);
      const onlyCancelled = failed.length > 0 && failed.every(gh.isCancelled);
      setPhase(n, onlyCancelled ? "retrying cancelled CI" : "retrying failed hosted jobs");
      const beforeRetry = async () => {
        await guard();
        if (onlyCancelled && await gh.releaseBuildRunning()) throw new Error("Cancelled CI waits for release build");
      };
      const retried = onlyCancelled ? await gh.rerunCancelled(expectedHead, beforeRetry) :
        await gh.rerunFailedJobs(pr, beforeRetry);
      if (retried > 0) recentPush.set(n, Date.now());
      terminalAttempted = true;
      const note = retried > 0 ? `Restarted ${retried} ${onlyCancelled ? "cancelled workflow(s)" : "failed job(s)"} for ${expectedHead}` :
        `No eligible CI retries remain for ${expectedHead}`;
      await claim.finish("released", note, ctx.signal);
      return;
    }
    if (kind === "update-branch") {
      setPhase(n, "updating branch");
      const result = await claim.updateBranch(ctx.signal);
      await guard();
      if (result.updated && !ctx.advanceVersion && isNonaTarget(config.repo) && ctx.base === "main")
        refreshQueue.published(n, claim.baseAtAcquisition, result.head);
      // Coalesce repeated polls even when a concurrent refresh already landed.
      recentPush.set(n, Date.now());
      terminalAttempted = true;
      setPhase(n, "finalizing claim");
      const note = result.updated ? `verified merge ${result.head}; waiting for CI` : `already up to date at ${result.head}; no API write`;
      await claim.finish(result.updated ? "done" : "released", `update-branch: ${note}. PR: ${pr.url}`, ctx.signal);
      ilog.info(`update-branch · ${note}`);
      return;
    }
    setPhase(n, "preparing workspace");
    ws = await createWorkspace(n, ctx.base);
    await guard();
    if (await workspaceHead(ws) !== expectedHead) throw new Error("Prepared maintenance workspace does not match the captured PR head");
    if (kind === "conflicts") {
      setPhase(n, "merging base");
      ilog.info(`PR ${pr.url} conflicts with ${ctx.base} → merging ${ctx.base} in`);
      if (!(await mergeBaseInto(ws))) {
        await run("conflicts", "sonnet", `This branch (PR for issue #${n} "${issue.title}" in ${config.repo}) was merged with origin/${ctx.base} and has merge conflicts (see \`git status\`).
Resolve every conflict keeping the intent of BOTH sides (e.g. in a changelog keep all entries, in the right order). Remove all conflict markers and verify the resolved files. Do not stage or commit the merge: the harness will validate and stage the resolved contents and commit on the host.
${rules}`);
        await stageResolvedConflicts(ws);
        if (await hasConflicts(ws)) throw new Error("merge conflicts left unresolved");
      }
      await guard();
      setPhase(n, "committing merge");
      await commitAll(ws, `nona: #${n} merge ${ctx.base}`, async () => { await guard(); });
    } else {
      setPhase(n, "reading failed checks");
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

Find the cause and fix it on this branch. First reproduce the exact failing job using its narrowest equivalent command. After fixing it, run that targeted check again and confirm it passes before requesting broader validation. If the job is hosted-only, use a registered targeted hosted diagnostic when available, pinning the exact corrected commit. Report its result and any verification that remains pending.
${rules}`);
      await guard();
      setPhase(n, "committing CI fix");
      await commitAll(ws, `nona: #${n} fix CI`, async () => { await guard(); });
    }
    setPhase(n, "publishing PR changes");
    const prepared = ws;
    const publishedHead = await claim.publish(ctx.signal, async (freshIssue, check) => {
      await pushWithVerifiedLabels(freshIssue, prepared, check, expectedHead);
      return workspaceHead(prepared);
    });
    recentPush.set(n, Date.now());
    terminalAttempted = true;
    setPhase(n, "finalizing claim");
    await claim.finish("done", `${kind}: pushed ${publishedHead}; waiting for CI. PR: ${pr.url}`);
    setPhase(n, "cleaning workspace");
    await removeWorkspace(ws, publishedHead, async () => {
      await claim.assertReleased();
      if (ctx.signal.aborted) throw new Error("PR maintenance cancelled before workspace removal");
    }, path => ilog.info(`Preserved published worktree and local artifacts at ${path}`));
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
  const [tags, milestones] = await Promise.all([gh.listTags(), gh.listMilestones("all")]);
  const versions = orderedMilestones(milestones, tags);
  const evidence = prefetchHistory(milestones, new Set(tags));
  for (const ms of versions) {
    const tag = tagFor(ms.title);
    const strict = requiresReleaseEvidence(ms.title);
    if (!strict && tags.includes(tag)) {
      if (ms.state === "open") await gh.closeMilestone(ms.number);
      continue;
    }
    const issues = await evidence.issues(ms);
    verifyMilestoneMembers(ms, issues);
    if (issues.length === 0 && ms.state === "open" && !tags.includes(tag) && !isReleaseAnchor(ms.title)) continue;
    if (strict && tags.includes(tag)) {
      const status = await evidence.status(ms);
      if (!status.complete || !(await milestoneWorkClosed(ms, issues, status))) {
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
    // Verify all work, including open PRs and claims, before either creating the
    // release issue or tagging its commit. Never move blockers to make a release.
    if (issues.some(unfinished)) return;
    if (!(await milestoneWorkClosed(ms, issues))) {
      once(`release-counters-${ms.number}-${ms.open_issues}-${ms.closed_issues}`, () =>
        log("info", "release", `${tag}: waiting for verified issue/PR membership and zero open work`));
      return;
    }

    if (rel.length === 0) {
      const prev = tags.map(parseVer).filter((v): v is Ver => !!v && cmp(v, parseVer(tag)!) < 0).sort(cmp).pop();
      const n = await gh.createIssue(`Release ${tag}`, releaseBody(tag, prev && fmt(prev), ms.title),
        releaseIssueLabels(), ms.title);
      log("info", "release", `all issues of ${ms.title} are closed → opened release issue #${n}`, n);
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
