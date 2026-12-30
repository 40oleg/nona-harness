import assert from "node:assert/strict";
import { beforeEach, mock, test, type TestContext } from "node:test";
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { EventEmitter } from "node:events";
import { ordinaryResponse, type OrdinaryFixture } from "./ordinary-api.fixture.js";

const tempRoot = realpathSync.native(tmpdir());
const directory = mkdtempSync(join(tempRoot, "nona-release-order-"));
process.env.NONA_REPO = "40oleg/release-fixture";
process.env.NONA_PROVIDER = "codex";
process.env.NONA_WORK_AHEAD = "0";
process.env.NONA_RELEASE_ENFORCEMENT_FLOOR = "v0.34.0";
process.env.NONA_RELEASE_WORKFLOW = "release.yml";
process.env.NONA_RELEASE_REQUIRED_ASSETS = JSON.stringify(["nona-{version}-linux-x64.tar.gz", "SHA256SUMS"]);
process.env.NONA_WORKDIR = directory;
process.env.NONA_AUTO_MERGE = "false";
process.env.NONA_AUTO_RELEASE = "false";
process.env.NONA_ADOPT_VERSION_ISSUES = "false";
process.env.NONA_PREVENT_SLEEP = "false";
process.env.NONA_DASHBOARD = "false";
process.env.NONA_PRIORITY = "normal";
process.env.NONA_MAX_PARALLEL = "1";
process.env.NONA_CLAIM_LABEL = "blocked";

const sha = "a".repeat(40);
const issue = (number: number, version: string, title = "Implementation") => ({
  number, title, body: "", url: `https://example.test/issues/${number}`, author: { login: "owner" },
  labels: [{ name: "nona-agent" }], milestone: { number, title: version }, state: "OPEN", assignees: [],
});
const member = (number: number, title = "Implementation", state = "CLOSED") => ({
  number, title, state, labels: [] as { name: string }[], createdAt: "2026-10-01T00:00:00Z",
});
const milestone = (number: number, title: string, state = "open") => ({ number, title, state, open_issues: 0, closed_issues: 1 });
const successfulRun = () => ({
  id: 12, head_sha: sha, head_branch: "v0.34.0", event: "push", status: "completed", conclusion: "success",
  run_attempt: 1, run_started_at: "2026-10-31T01:00:00Z",
});
const published = () => ({
  id: 20, tag_name: "v0.34.0", draft: false, published_at: "2026-10-31T01:00:00Z",
  assets: [
    { name: "nona-0.34.0-linux-x64.tar.gz", state: "uploaded", size: 100 },
    { name: "SHA256SUMS", state: "uploaded", size: 80 },
  ],
});
type Fixture = {
  tags: string[]; milestones: ReturnType<typeof milestone>[];
  members: Record<string, ReturnType<typeof member>[]>;
  release: ReturnType<typeof published> | null; runs: ReturnType<typeof successfulRun>[];
  tagSha: string | null; error?: string; prs: any[]; queued: ReturnType<typeof issue>[];
  closingSha?: string | null;
  noChangeSha?: string | null;
  taggedCommit?: string;
  issueVersions?: Record<number, string>;
  createdReleaseMilestone?: string;
  createdReleaseLabels?: string[];
  metadataError?: string;
  issueMetadata?: Record<number, Record<string, unknown>>;
  recordWorkspace?: boolean;
  retained?: number[];
  retryMetadata?: Record<string, unknown>;
  retryComment?: () => void;
  claimComments?: any[];
  ordinary?: OrdinaryFixture;
  claimEvents?: any[];
  beforePrepare?: () => void;
  duringPrepare?: () => Promise<void>;
  onTerminal?: () => void;
  agentResult?: { ok: boolean; text: string; stop?: string; error?: string };
  pushError?: boolean;
  unchanged?: boolean;
  duringPush?: () => Promise<void>;
  terminalError?: boolean;
  duringLabels?: () => void;
  ciAttempts?: number;
  retryPlan?: boolean;
  remoteHead?: string;
  remoteBase?: string;
  mainReads?: number;
  remoteBaseError?: boolean;
  pullBase?: Record<string, unknown>;
  pullHead?: Record<string, unknown>;
  afterClaimComment?: () => void | Promise<void>;
  afterClaimLabel?: () => void;
  beforeCleanup?: () => void;
  workspaceEvents?: string[];
  afterAgent?: () => void;
  duringAgent?: (options: { signal: AbortSignal; prompt: string }) => Promise<void>;
  duringPipeline?: (signal: AbortSignal) => Promise<void>;
  ownershipReadError?: boolean;
  beforeMergeBase?: () => void;
  openMembership?: "open-pr" | "malformed";
  releasePR?: string;
  approval?: { id: number; login: string; body: string };
  unauthorized?: boolean;
  wip?: ReturnType<typeof issue>[];
  duringUpdate?: (number: number, expectedHead: string) => Promise<void>;
  duringReconcile?: () => Promise<void>;
  apiCommit?: any;
  apiComparison?: any;
  apiRequests?: string[][];
  apiHook?: (args: string[], path: string) => void;
  actions: string[]; queries: string[];
};
let fixture: Fixture;
mock.module("node:timers/promises", { namedExports: {
  setTimeout: async (ms: number, value?: any, options?: any) => {
    if (ms !== 1000) return pause(ms, value, options);
    options?.signal?.throwIfAborted(); await fixture.duringReconcile?.(); options?.signal?.throwIfAborted();
  },
} });
let clock = Date.now();
const now = mock.method(Date, "now", () => clock);
const action = (name: string) => async (...args: any[]) => { fixture.actions.push(`${name}:${args[0]}`); };
const checkError = (operation: string) => {
  fixture.queries.push(operation);
  if (fixture.error === operation) throw new Error(`HTTP 503: ${operation} unavailable`);
};
const isFailed = (c: any) => ["failure", "cancelled", "timed_out"].includes(c.conclusion);
const logMessages: string[] = [];
const liveActivity = new Map<number, any>();
const ilog = { info: (s: string) => logMessages.push(s), warn: (s: string) => logMessages.push(s), error: (s: string) => logMessages.push(s) };

// Mock only external boundaries. The real version selector, dispatcher, PR maintenance and
// release finalizer run together, without gh, git, a model process or repository mutations.
class StaleIntegrationError extends Error {}
mock.module("../src/github.ts", { namedExports: {
  StaleIntegrationError,
  verifyTargetRepository: async () => {},
  maintenanceAPI: async (...args: string[]) => {
    const comments = fixture.claimComments ??= [];
    const events = fixture.claimEvents ??= [];
    const path = args.find(a => a.startsWith("repos/")) ?? args[0];
    fixture.apiRequests?.push(args);
    fixture.apiHook?.(args, path);
    if (path === "user") return { login: "owner" };
    const ordinary = fixture.ordinary;
    if (ordinary && (new RegExp("/issues/" + ordinary.issue.number + "(?:/|$)").test(path) ||
      ordinary.comments.some(c => path.endsWith("/issues/comments/" + c.id)))) {
      const response = ordinaryResponse(["api", ...args], ordinary);
      if (response === undefined) throw new Error("Unknown ordinary fixture request: " + path);
      if (path.includes("/issues/comments/") && args.includes("PATCH") && args.some(a => a.includes('"state":"working"')))
        fixture.actions.push("status:" + ordinary.issue.number);
      return JSON.parse(response);
    }
    if (fixture.ownershipReadError) throw new Error("ownership read unavailable");
    if (path.includes("/compare/")) return fixture.apiComparison ?? {
      base_commit: { sha: fixture.remoteBase ?? sha }, merge_base_commit: { sha: "d".repeat(40) }, status: "behind", ahead_by: 0, behind_by: 1,
    };
    if (path.includes("/commits/")) return fixture.apiCommit;
    const prNumber = Number(path.match(/pulls\/(\d+)/)?.[1]);
    if (prNumber) {
      const p = fixture.prs.find(p => p.number === prNumber);
      return { number: p.number, state: "open", draft: p.isDraft ?? false, body: p.body ?? null,
        milestone: p.milestone ?? null, changed_files: 1,
        head: { ref: p.headRefName, sha: p.headRefOid, repo: { full_name: config.repo }, ...fixture.pullHead },
        base: { ref: "main", sha, repo: { full_name: config.repo }, ...fixture.pullBase } };
    }
    if (path.endsWith("comments?per_page=100")) return [structuredClone(comments)];
    if (path.endsWith("events?per_page=100")) return [structuredClone(events)];
    if (path.includes("/issues/comments/")) {
      const c = comments.find(c => c.id === Number(path.split("/").pop()));
      if (args.includes("PATCH")) {
        if (fixture.terminalError) throw new Error("terminal delivery failed");
        c.body = args.find(a => a.startsWith("body="))!.slice(5);
        if (c.body.includes('"state":"done"')) fixture.onTerminal?.();
      }
      return structuredClone(c);
    }
    if (path.endsWith("/comments") && args.includes("POST")) {
      const c = { id: 2000 + comments.length, body: args.find(a => a.startsWith("body="))!.slice(5), user: { login: "owner" } };
      comments.push(c); await fixture.afterClaimComment?.(); return structuredClone(c);
    }
    const n = Number(path.match(/issues\/(\d+)/)?.[1]);
    const metadata = (fixture.issueMetadata ??= {})[n] ??= {};
    if (path.endsWith("/labels") && args.includes("POST")) {
      if (fixture.recordWorkspace) fixture.actions.push("maintenance-claim");
      const existing = metadata.labels as { name: string }[] ?? [{ name: "nona-agent" }];
      metadata.labels = [...existing, { name: "blocked" }];
      events.push({ id: 3000 + events.length, event: "labeled", label: { name: "blocked" }, actor: { login: "owner" }, created_at: new Date().toISOString() });
      fixture.afterClaimLabel?.();
      return metadata.labels;
    }
    if (path.endsWith("/labels/blocked") && args.includes("DELETE")) {
      metadata.labels = (metadata.labels as { name: string }[]).filter(l => l.name !== "blocked");
      events.push({ id: 3000 + events.length, event: "unlabeled", label: { name: "blocked" }, actor: { login: "owner" }, created_at: new Date().toISOString() });
      return metadata.labels;
    }
    throw new Error(`Unexpected maintenance API: ${args.join(" ")}`);
  },
  listTags: async () => { checkError("tags"); return fixture.tags; },
  listMilestones: async (state = "open") => { checkError("milestones"); return fixture.milestones.filter((m) => state === "all" || m.state === state); },
  issuesInMilestone: async (ms: string | { title: string }, includeOpenPRs = false) => {
    if (onMembers) await onMembers(typeof ms === "string" ? ms : ms.title);
    checkError("issues");
    const members = fixture.members[typeof ms === "string" ? ms : ms.title] ?? [];
    return includeOpenPRs && fixture.openMembership === "open-pr" ? [...members, member(919, "Open PR", "OPEN")] : members;
  },
  milestoneHasNoOpenMembers: async (number: number) => {
    fixture.queries.push(`open-member-number:${number}`);
    checkError("open-members");
    if (fixture.openMembership === "malformed") throw new Error("Invalid open milestone member metadata");
    return fixture.openMembership !== "open-pr";
  },
  tagCommit: async () => { checkError("tag"); return fixture.tagSha; },
  releaseForTag: async () => { checkError("release"); return fixture.release; },
  releaseWorkflowRuns: async () => { checkError("workflow"); return fixture.runs; },
  getIssue: async (n: number) => {
    fixture.queries.push("issue:" + n);
    if (n === fixture.ordinary?.issue.number) return structuredClone(fixture.ordinary.issue);
    return { ...issue(n, fixture.issueVersions?.[n] ?? (n === 286 || n === 369 ? "v0.33.0" : n >= 350 ? "v0.35.0" : "v0.34.0"), n === 341 ? "Release v0.34.0" : "Implementation"), ...fixture.issueMetadata?.[n] };
  },
  listHarnessPRs: async () => fixture.prs,
  integrationState: (p: any) => p.integration ?? "verified",
  checksSucceeded: (cs: any[]) => cs.some(c => c.conclusion === "success") && cs.every(c => ["skipped","neutral","success"].includes(c.conclusion)),
  pullRequestCILabels: async () => ["full-ci"],
  isFailed, isPending: (c: any) => c.status !== "completed", isCancelled: (c: any) => c.conclusion === "cancelled",
  cancelPending: async () => { fixture.actions.push("cancel"); return 1; },
  countPRComments: async () => fixture.ciAttempts ?? 0,
  mergePR: async (pr: any, _base: string, guard: () => Promise<void>, version?: string) => {
    await guard();
    fixture.queries.push("merge-version:" + version);
    if (pr.mergeFailure) throw pr.mergeFailure;
    fixture.actions.push(`merge:${pr.number}`);
  },
  updateStatus: action("status"), setLabels: action("labels"), commentPR: action("comment-pr"), finishPR: action("finish-pr"),
  closePR: action("close-pr"), closeIssue: action("close-issue"),
  closeMilestone: async (n: number) => { fixture.actions.push(`close-milestone:${n}`); fixture.milestones.find((m) => m.number === n)!.state = "closed"; },
  releaseBuildRunning: async () => false, rerunCancelled: async (head: string, guard: () => Promise<void>) => {
    await guard();
    fixture.actions.push("rerun:" + head);
    return 1;
  },
  failedJobRetryPlan: async () => fixture.retryPlan ? [{ runId: 9, jobIds: [10] }] : [], rerunFailedJobs: async () => 0,
  priorityBuildRunning: async () => false,
  commitDate: async () => Date.now() - 3_600_000,
  updateBranch: async (number: number, expectedHead: string) => {
    fixture.actions.push(`update-branch:${number}:${expectedHead}`);
    await fixture.duringUpdate?.(number, expectedHead);
  },
  closingMergeCommit: async () => fixture.closingSha === undefined ? sha : fixture.closingSha,
  verifiedReleaseHead: async () => fixture.noChangeSha ?? null,
  comment: async (...args: any[]) => { fixture.retryComment?.(); await action("comment")(...args); },
  addLabel: action("adopt"),
  createIssue: async (_title: string, _body: string, _labels: string[], milestone?: string) => {
    fixture.actions.push("create-release"); fixture.createdReleaseMilestone = milestone; fixture.createdReleaseLabels = _labels; return 900;
  },
  setMilestone: async (n: number, title: string) => {
    fixture.actions.push("move-milestone:" + n);
    (fixture.issueMetadata ??= {})[n] = { milestone: fixture.milestones.find(m => m.title === title) };
  },
  ensureLabels: async () => {}, trustedUsers: async () => new Set(["owner"]), listWip: async () => fixture.wip ?? [],
  ensureIssueMetadata: async (number: number, required: string[], milestone: string, mode: string) => {
    fixture.queries.push(`verify-release-metadata:${number}:${milestone}:${required.join(",")}:${mode}`);
    if (fixture.metadataError) throw new Error(fixture.metadataError);
  },
  readStatus: async (n: number) => { fixture.queries.push(`status:${n}`); return null; },
  issueMeta: async (n: number) => ({ number: n, title: "Candidate", author: "owner", assignees: ["another-worker"], labels: ["blocked"],
    updatedAt: clock - 13 * 3_600_000, isPR: false, state: "OPEN", milestone: "v0.34.0", ...fixture.retryMetadata }),
  lastPRActivity: async () => 0,
  listFreeIssues: async () => fixture.queued, isAuthorized: async (i: { number: number }) => {
    fixture.queries.push("authorize:" + i.number);
    return { ok: !fixture.unauthorized, why: "fixture owner", approval: fixture.approval };
  },
  defaultBranch: async () => "main", claim: action("claim"), closeVerified: action("verified"),
  failedChecksLog: async () => "fixture failure", markFailed: action("failed"),
  ciLabels: () => ["full-ci"],
  findOpenPR: async () => fixture.releasePR ?? "https://example.test/pr/1",
  addPRLabels: async (url: string) => {
    fixture.actions.push("verify-ci-labels"); fixture.duringLabels?.();
    return { added: false, headSha: fixture.prs.find(p => p.url === url)?.headRefOid };
  },
  release: async (i: any) => { fixture.actions.push(`release-claim:${i.number}`); },
} });
mock.module("../src/git.ts", { namedExports: {
  assertWorkspaceAvailable: async (n: number) => {
    if (fixture.retained?.includes(n)) throw new Error("retained worktree for " + n);
  },
  ensureClone: async () => {}, createWorkspace: async (n: number) => { fixture.workspaceEvents?.push("prepare"); fixture.beforePrepare?.(); await fixture.duringPrepare?.(); if (fixture.recordWorkspace) fixture.actions.push("prepare-workspace"); return { dir: directory, branch: `nona/issue-${n}`, base: "main" }; },
  workspaceHead: async (ws: any) => ws.branch === `nona/issue-${fixture.ordinary?.issue.number}` ? sha :
    ws.localHead ?? fixture.prs.find(p => p.headRefName === ws.branch).headRefOid,
  workspaceClean: async () => true,
  removeWorkspace: async (_ws: any, _head?: string, guard?: () => Promise<void>) => { fixture.beforeCleanup?.(); await guard?.(); fixture.workspaceEvents?.push("remove"); }, commitsAhead: async () => 0, changedFiles: async () => [], diffStat: async () => "",
  push: async (ws: any, guard?: () => Promise<void>) => {
    await guard?.();
    if (fixture.pushError) throw new Error("publication failed");
    fixture.actions.push("push");
    if (ws.localHead) {
      fixture.prs.find(p => p.headRefName === ws.branch).headRefOid = ws.localHead;
      fixture.remoteHead = ws.localHead;
    }
    await fixture.duringPush?.();
  }, pushProgress: async () => {},
  commitAll: async (ws: any, _message: string, guard?: () => Promise<void>) => {
    await guard?.();
    if (fixture.unchanged) return false;
    fixture.workspaceEvents?.push("commit");
    ws.localHead = "8".repeat(40);
    return true;
  },
  stageResolvedConflicts: async () => { fixture.actions.push("stage-resolved-conflicts"); },
  hasConflicts: async () => fixture.prs.some((pr) => pr.mergeable === "CONFLICTING") && !fixture.actions.includes("stage-resolved-conflicts"),
  mergeBaseInto: async () => { fixture.beforeMergeBase?.(); return !fixture.prs.some((pr) => pr.mergeable === "CONFLICTING"); }, remoteTagExists: async () => fixture.tags.includes("v0.34.0"),
  tagAndPush: async (tag: string, commit: string) => { fixture.taggedCommit = commit; fixture.actions.push(`tag:${tag}`); fixture.tags.push(tag); },
  baseHead: async (branch: string) => {
    if (branch === "main") fixture.mainReads = (fixture.mainReads ?? 0) + 1;
    if (branch === "main" && fixture.remoteBaseError) throw new Error("live target read unavailable");
    return branch === "main" ? fixture.remoteBase ?? sha : fixture.remoteHead ?? fixture.prs.find(p => p.headRefName === branch)?.headRefOid ?? sha;
  },
} });
mock.module("../src/log.ts", { namedExports: {
  forIssue: () => ilog, log: (_level: string, _scope: string, s: string) => logMessages.push(s),
  setPhase: (issue: number, phase: string, model = "-") => { liveActivity.set(issue, { issue, phase, model, startedAt: clock, lastEventAt: clock, costUsd: 0 }); },
  activity: liveActivity, fmtDuration: () => "0s", logDir: directory,
} });
mock.module("../src/agent.ts", { namedExports: {
  NETWORK_TEXT: /network error/, runAgent: async (options: any) => { fixture.actions.push(`agent:${options.issue}`); await fixture.duringAgent?.(options); fixture.afterAgent?.(); return fixture.agentResult ?? { ok: true, text: "fixed" }; },
} });
mock.module("../src/pipeline.ts", { namedExports: {
  StopError: class extends Error {}, runPipeline: async (_issue: any, _ws: any, _mode: any, signal: AbortSignal) => { await fixture.duringPipeline?.(signal); return { noChangesNeeded: true, body: "fixture" }; },
} });
const releases = await import("../src/release.js");
const { config } = await import("../src/config.js");

beforeEach(() => {
  config.workAhead = 0;
  liveActivity.clear();
  clock += 60_000;
  fixture = {
    tags: ["v0.33.0", "v0.34.0"],
    milestones: [milestone(33, "v0.33.0", "closed"), milestone(34, "v0.34.0"), milestone(35, "v0.35.0")],
    members: { "v0.33.0": [member(330)], "v0.34.0": [member(341, "Release v0.34.0")], "v0.35.0": [member(351, "Later task", "OPEN")] },
    tagSha: sha, release: published(), runs: [successfulRun()], prs: [], queued: [], actions: [], queries: [],
  };
  config.autoMerge = false;
  config.ciFixAttempts = 0;
  config.autoRelease = false;
  config.adoptVersionIssues = false;
  config.releaseEnforcementFloor = "v0.34.0";
  config.releaseEnforcementFloorConfigured = true;
  config.releaseIssueLabels = ["documentation", "complex"];
});

for (const [name, alter] of [
  ["missing release", () => { fixture.release = null; }],
  ["draft release", () => { fixture.release!.draft = true; }],
  ["unpublished release", () => { fixture.release!.published_at = ""; }],
  ["missing tag", () => { fixture.tags = ["v0.33.0"]; fixture.tagSha = null; }],
  ["missing peeled tag commit", () => { fixture.tagSha = null; }],
  ["missing release workflow", () => { fixture.runs = []; }],
  ["running release workflow", () => { fixture.runs[0].status = "in_progress"; fixture.runs[0].conclusion = ""; }],
  ["failed release workflow", () => { fixture.runs[0].conclusion = "failure"; }],
  ["cancelled release workflow", () => { fixture.runs[0].conclusion = "cancelled"; }],
  ["wrong workflow SHA", () => { fixture.runs[0].head_sha = "b".repeat(40); }],
  ["manual dry run", () => { fixture.runs[0].event = "workflow_dispatch"; }],
  ["wrong tag ref", () => { fixture.runs[0].head_branch = "v0.35.0"; }],
  ["partial uploaded assets", () => { fixture.release!.assets.pop(); }],
  ["empty uploaded asset", () => { fixture.release!.assets[0].size = 0; }],
  ["unfinished asset upload", () => { fixture.release!.assets[0].state = "new"; }],
  ["release for another tag", () => { fixture.release!.tag_name = "v0.35.0"; }],
  ["new failed run after earlier success", () => { fixture.runs.push({ ...successfulRun(), id: 13, conclusion: "failure" }); }],
  ["older workflow run rerun after a newer success", () => { fixture.runs.push({ ...successfulRun(), id: 11, run_attempt: 2, run_started_at: "2026-10-31T02:00:00Z", status: "in_progress", conclusion: "" }); }],
  ["older workflow run failed on a newer attempt", () => { fixture.runs.push({ ...successfulRun(), id: 11, run_attempt: 2, run_started_at: "2026-10-31T02:00:00Z", conclusion: "failure" }); }],
  ["unknown workflow ordering", () => { (fixture.runs[0] as any).id = undefined; }],
  ["unknown workflow attempt", () => { (fixture.runs[0] as any).run_attempt = undefined; }],
  ["unknown workflow attempt time", () => { (fixture.runs[0] as any).run_started_at = undefined; }],
  ["unknown release metadata", () => { fixture.error = "release"; }],
  ["unknown workflow metadata", () => { fixture.error = "workflow"; }],
  ["unknown tag metadata", () => { fixture.error = "tag"; }],
] as [string, () => void][]) {
  test(`${name} keeps the tagged v0.34.0 current`, async () => {
    fixture.milestones[1].state = "closed"; // premature closure must not mask any missing evidence
    alter();
    assert.equal(await releases.currentVersion(), "v0.34.0");
  });
}

test("closed but unpublished milestone remains current and historical releases do not retro-block it", async () => {
  fixture.milestones[1].state = "closed";
  fixture.release = null;
  assert.equal(await releases.currentVersion(), "v0.34.0");
});
test("published release still requires final milestone closure", async () => {
  assert.equal(await releases.currentVersion(), "v0.34.0");
});
test("tagged milestone cannot bypass final closure just because its issue list is empty", async () => {
  fixture.members["v0.34.0"] = [];
  fixture.milestones[1].closed_issues = 0;
  assert.equal(await releases.currentVersion(), "v0.34.0");
  await releases.manageReleases("main");
  assert.ok(fixture.actions.includes("close-milestone:34"));
});
for (const [name, counts] of [
  ["populated", { open_issues: 1, closed_issues: 0 }],
  ["unknown", { open_issues: undefined, closed_issues: 0 }],
] as const) {
  test(`empty untagged milestone with ${name} snapshot counters cannot select or prepare the next release`, async () => {
    fixture.tags = ["v0.33.0"];
    fixture.members["v0.34.0"] = [];
    fixture.members["v0.35.0"] = [member(351)];
    Object.assign(fixture.milestones[1], counts);
    await assert.rejects(releases.currentVersion(), /milestone.*v0\.34\.0/i);
    await assert.rejects(releases.manageReleases("main"), /milestone.*v0\.34\.0/i);
    assert.deepEqual(fixture.actions, []);
  });
  for (const state of ["open", "closed"]) {
    test(`published ${state} milestone with ${name} snapshot counters cannot finalize from empty issue evidence`, async () => {
      fixture.members["v0.34.0"] = [];
      fixture.members["v0.35.0"] = [member(351)];
      Object.assign(fixture.milestones[1], counts, { state });
      await assert.rejects(releases.currentVersion(), /milestone.*v0\.34\.0/i);
      await assert.rejects(releases.manageReleases("main"), /milestone.*v0\.34\.0/i);
      assert.deepEqual(fixture.actions, []);
    });
  }
}
test("genuinely empty unanchored placeholder still yields after the configured first release finishes", async () => {
  fixture.milestones[1].state = "closed";
  fixture.milestones[2].closed_issues = 0;
  fixture.members["v0.35.0"] = [];
  fixture.milestones.push(milestone(36, "v0.36.0"));
  fixture.members["v0.36.0"] = [member(361)];
  assert.equal(await releases.currentVersion(), "v0.36.0");
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, ["create-release"]);
  assert.equal(fixture.createdReleaseMilestone, "v0.36.0");
});
test("configured first release stays current even with a verified empty milestone and no tag", async () => {
  fixture.tags = ["v0.33.0"];
  fixture.members["v0.34.0"] = [];
  fixture.milestones[1].closed_issues = 0;
  assert.equal(await releases.currentVersion(), "v0.34.0");
});
test("configured empty first release is prepared before a ready later version", async () => {
  fixture.tags = ["v0.33.0"];
  fixture.members["v0.34.0"] = [];
  fixture.milestones[1].closed_issues = 0;
  fixture.members["v0.35.0"] = [member(351)];
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, ["create-release"]);
  assert.equal(fixture.createdReleaseMilestone, "v0.34.0");
  assert.deepEqual(fixture.createdReleaseLabels, ["nona-agent", "nona-agent:release", "documentation", "complex"]);
});
for (const tagged of [false, true]) {
  test(`missing configured floor milestone holds later work when its tag is ${tagged ? "present" : "absent"}`, async () => {
    fixture.milestones = fixture.milestones.filter((m) => m.title !== "v0.34.0");
    fixture.tags = tagged ? ["v0.33.0", "v0.34.0"] : ["v0.33.0"];
    fixture.members["v0.35.0"] = [member(351)];
    await assert.rejects(releases.currentVersion(), /milestone.*v0\.34\.0/i);
    await assert.rejects(releases.manageReleases("main"), /milestone.*v0\.34\.0/i);
    assert.deepEqual(fixture.actions, []);
  });
}
test("enforced tag beyond the floor cannot lose its final milestone evidence", async () => {
  fixture.milestones[1].state = "closed";
  fixture.milestones = fixture.milestones.filter((m) => m.title !== "v0.35.0");
  fixture.milestones.push(milestone(36, "v0.36.0"));
  fixture.members["v0.36.0"] = [member(361)];
  fixture.tags.push("v0.35.0");
  await assert.rejects(releases.manageReleases("main"), /milestone.*v0\.35\.0/i);
  await assert.rejects(releases.currentVersion(), /milestone.*v0\.35\.0/i);
  assert.deepEqual(fixture.actions, []);
});
test("missing future milestone evidence does not block earlier current release repair", async () => {
  fixture.release = null;
  fixture.tags.push("v0.35.0");
  fixture.milestones = fixture.milestones.filter((m) => m.title !== "v0.35.0");
  fixture.prs = [pr(341)];
  assert.equal(await releases.currentVersion(), "v0.34.0");
  assert.deepEqual((await releases.maintainPRs(() => false, ctx)).map((job) => [job.issue, job.kind]), [[341, "ci-fix"]]);
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});
test("generic default enforcement floor does not invent a required v0.0.0 milestone", async () => {
  config.releaseEnforcementFloor = "v0.0.0";
  config.releaseEnforcementFloorConfigured = false;
  fixture.tags = [];
  fixture.milestones = [milestone(35, "v0.35.0")];
  assert.equal(await releases.currentVersion(), "v0.35.0");
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});
test("all publication evidence and closed milestone unlock the next version", async () => {
  fixture.milestones[1].state = "closed";
  assert.equal(await releases.currentVersion(), "v0.35.0");
});
test("successful latest rerun supersedes the failure of a newer workflow run ID", async () => {
  fixture.milestones[1].state = "closed";
  fixture.runs[0].conclusion = "failure";
  fixture.runs.push({ ...successfulRun(), id: 11, run_attempt: 2, run_started_at: "2026-10-31T02:00:00Z" });
  assert.equal(await releases.currentVersion(), "v0.35.0");
});
test("evidence reads are shared briefly and an expired success cannot hide an outage", async () => {
  fixture.milestones[1].state = "closed";
  assert.equal(await releases.currentVersion(), "v0.35.0");
  assert.equal(await releases.currentVersion(), "v0.35.0");
  assert.equal(fixture.queries.filter((q) => q === "workflow").length, 1);
  fixture.error = "release";
  clock += 15_001;
  assert.equal(await releases.currentVersion(), "v0.34.0");
});
let onMembers: ((title: string) => Promise<void>) | undefined;
test("Nona reads three closed memberships at most and consumes errors in release order", async t => {
  const repo = config.repo;
  t.after(() => { config.repo = repo; onMembers = undefined; });
  config.repo = "nona-friends/nona";
  fixture.milestones = [34,35,36,37].map(n => milestone(n, "v0." + n + ".0", "closed"));
  fixture.tags = fixture.milestones.map(m => m.title);
  const reads: string[] = [];
  onMembers = async title => {
    reads.push(title);
    if (title === "v0.35.0") throw Error("unavailable second membership");
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  fixture.openMembership = "open-pr";
  assert.equal(await releases.currentVersion(), "v0.34.0");
  assert.deepEqual(reads, fixture.tags.slice(0, 3));
  fixture.openMembership = undefined;
  reads.length = 0;
  await assert.rejects(releases.currentVersion(), /unavailable second membership/);
  assert.deepEqual(reads, fixture.tags.slice(0, 3));
  reads.length = 0;
  await assert.rejects(releases.manageReleases("main"), /unavailable second membership/);
  assert.deepEqual(reads, fixture.tags.slice(0, 3));
  assert.deepEqual(fixture.actions, []);
});
test("concurrent release-order guards share one live scan and a later call verifies again", async () => {
  fixture.milestones[1].state = "closed";
  const observations: string[] = [];
  const versions = await Promise.all([
    releases.currentVersion((version) => observations.push(version!)),
    releases.currentVersion((version) => observations.push(version!)),
    releases.currentVersion(),
  ]);
  assert.deepEqual(versions, ["v0.35.0", "v0.35.0", "v0.35.0"]);
  assert.deepEqual(observations, ["v0.35.0", "v0.35.0"]);
  assert.equal(fixture.queries.filter(q => q === "tags").length, 1);
  fixture.error = "milestones";
  await assert.rejects(releases.currentVersion());
  assert.equal(fixture.queries.filter(q => q === "tags").length, 2);
  fixture.error = undefined;
  assert.equal(await releases.currentVersion(), "v0.35.0");
  assert.equal(fixture.queries.filter(q => q === "tags").length, 3);
});
test("advance dispatch window includes only configured following open milestones", async () => {
  fixture.milestones.push(milestone(36, "v0.36.0"), milestone(37, "v0.37.0", "closed"), milestone(38, "v0.38.0"));
  assert.deepEqual(await releases.workAheadVersions("v0.34.0"), []);
  config.workAhead = 2;
  assert.deepEqual(await releases.workAheadVersions("v0.34.0"), ["v0.35.0", "v0.36.0"]);
  assert.deepEqual(await releases.workAheadVersions(undefined), []);
  assert.deepEqual(await releases.workAheadVersions("v0.36.0"), ["v0.38.0"]);
});
test("milestone metadata failure cannot select a later issue as fallback", async () => {
  fixture.error = "milestones";
  await assert.rejects(releases.currentVersion(), /unavailable/);
});
test("tag metadata failure cannot select a later issue as fallback", async () => {
  fixture.error = "tags";
  await assert.rejects(releases.currentVersion(), /unavailable/);
});

const pr = (n: number, conclusion = "failure") => ({
  number: n + 1000, url: `https://example.test/pull/${n + 1000}`, headRefName: `nona/issue-${n}`, headRefOid: `${n}`.padEnd(40, "0"),
  isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", createdAt: "2026-10-01T00:00:00Z",
  statusCheckRollup: [{ name: "native-platforms", status: "completed", conclusion }],
});
const ctx = { base: "main", mode: () => "codex" as const, signal: new AbortController().signal };

for (const [name, arrange] of [
  ["open PR", () => { fixture.openMembership = "open-pr"; }],
  ["malformed membership", () => { fixture.openMembership = "malformed"; }],
  ["unavailable membership", () => { fixture.error = "open-members"; }],
] as [string, () => void][]) {
  test(`${name} holds a published closed version current while CI repair remains available`, async () => {
    fixture.milestones[1].state = "closed";
    fixture.prs = [pr(341)];
    arrange();
    assert.deepEqual((await releases.maintainPRs(() => false, ctx)).map((job) => [job.issue, job.kind]), [[341, "ci-fix"]]);
    assert.equal(await releases.currentVersion(), "v0.34.0");
    assert.deepEqual(fixture.actions, []);
    assert.ok(fixture.queries.includes("open-member-number:34"));
  });
  test(`${name} prevents final milestone closure despite zero counters and all closed issues`, async () => {
    arrange();
    await releases.manageReleases("main");
    assert.deepEqual(fixture.actions, []);
    assert.equal(fixture.milestones[1].state, "open");
    assert.ok(fixture.queries.includes("open-member-number:34"));
  });
  test(`${name} prevents a closed published milestone from yielding to next release preparation`, async () => {
    fixture.milestones[1].state = "closed";
    fixture.members["v0.35.0"] = [member(351)];
    arrange();
    await releases.manageReleases("main");
    assert.deepEqual(fixture.actions, []);
    assert.ok(fixture.queries.includes("open-member-number:34"));
  });
  test(`${name} prevents tagging despite zero counters and a closed merged release issue`, async () => {
    fixture.tags = ["v0.33.0"];
    arrange();
    await releases.manageReleases("main");
    assert.deepEqual(fixture.actions, []);
    assert.ok(fixture.queries.includes("open-member-number:34"));
  });
}

for (const [name, counts] of [
  ["positive open", { open_issues: 1, closed_issues: 1 }],
  ["unknown open", { open_issues: undefined, closed_issues: 1 }],
  ["unknown closed", { open_issues: 0, closed_issues: undefined }],
  ["nonnumeric open", { open_issues: "0", closed_issues: 1 }],
  ["negative closed", { open_issues: 0, closed_issues: -1 }],
] as const) {
  test(`${name} counters keep a published closed version current and allow its CI repair`, async () => {
    Object.assign(fixture.milestones[1], counts, { state: "closed" });
    fixture.prs = [pr(341)];
    const jobs = await releases.maintainPRs(() => false, ctx);
    assert.deepEqual(jobs.map((job) => [job.issue, job.kind]), [[341, "ci-fix"]]);
    assert.equal(await releases.currentVersion(), "v0.34.0");
    assert.deepEqual(fixture.actions, []);
  });
  test(`${name} counters prevent final milestone closure despite nonempty all-closed members`, async () => {
    Object.assign(fixture.milestones[1], counts);
    await releases.manageReleases("main");
    assert.deepEqual(fixture.actions, []);
    assert.equal(fixture.milestones[1].state, "open");
  });
  test(`${name} counters on a closed published milestone prevent preparing the next release`, async () => {
    Object.assign(fixture.milestones[1], counts, { state: "closed" });
    fixture.members["v0.35.0"] = [member(351)];
    await releases.manageReleases("main");
    assert.deepEqual(fixture.actions, []);
  });
  test(`${name} counters prevent tagging despite a closed merged release issue`, async () => {
    Object.assign(fixture.milestones[1], counts);
    fixture.tags = ["v0.33.0"];
    await releases.manageReleases("main");
    assert.deepEqual(fixture.actions, []);
  });
}

test("current and advance PRs show CI failures while the workflow is still pending, without starting repair", async (t) => {
  const repo = config.repo;
  t.after(() => { config.repo = repo; });
  config.repo = "nona-friends/nona";
  config.workAhead = 1;
  fixture.release = null;
  fixture.issueMetadata = { 386: { labels: [{ name: "nona-agent" }, { name: "nona-agent:done" }] } };
  const pending = [
    { name: "linux", status: "in_progress", conclusion: "" },
    { name: "macOS", status: "queued", conclusion: "" },
  ];
  const mixed = [
    { name: "windows (1/4)", status: "completed", conclusion: "failure" },
    { name: "windows (4/4)", status: "completed", conclusion: "failure" },
    ...pending,
  ];
  const cancelled = pr(343, "cancelled");
  cancelled.statusCheckRollup.push(...pending);
  fixture.prs = [{ ...pr(342), statusCheckRollup: mixed }, { ...pr(386), statusCheckRollup: mixed }, cancelled];
  const observed = new Map<number | undefined, [string, string]>();
  const jobs = await releases.maintainPRs(() => false, { ...ctx,
    observePR: (_pr, issue, state, reason) => observed.set(issue, [state, reason]),
  });
  for (const issue of [342, 386]) {
    const result = observed.get(issue);
    assert.ok(result);
    assert.equal(result[0], "blocked");
    assert.match(result[1], /2 failed and 2 pending/);
  }
  assert.equal(observed.get(343)?.[0], "waiting");
  assert.deepEqual(jobs, []);
  assert.deepEqual(fixture.actions, []);
});

test("a completed failed workflow is retried while an independent workflow is still pending", async () => {
  fixture.release = null;
  fixture.retryPlan = true;
  const failed = pr(341);
  fixture.prs = [{ ...failed, statusCheckRollup: [...failed.statusCheckRollup, { name: "independent", status: "in_progress", conclusion: "" }] }];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(jobs.map(job => [job.issue, job.kind]), [[341, "retry-ci"]]);
  assert.deepEqual(fixture.actions, []);
});

test("current CI repair works with auto-merge off and future PRs are preserved", async () => {
  fixture.release = null;
  fixture.prs = [pr(341), pr(351), pr(342, "success")];
  const observed: [number | undefined, string, string][] = [];
  const jobs = await releases.maintainPRs(() => false, { ...ctx,
    observePR: (_pr, issue, state, reason) => observed.push([issue, state, reason]),
  });
  assert.deepEqual(jobs.map((j) => [j.issue, j.kind]), [[341, "ci-fix"]]);
  assert.ok(observed.some(([issue, state, reason]) => issue === 341 && state === "queued" && /CI repair/.test(reason)));
  assert.ok(observed.some(([issue, state, reason]) => issue === 351 && state === "waiting" && /current release/.test(reason)));
  assert.deepEqual(fixture.actions, []);
});

function hostedRepair(t: TestContext, isDraft = true) {
  const repo = config.repo;
  t.after(() => { config.repo = repo; });
  config.repo = "nona-friends/nona";
  config.autoMerge = true;
  config.workAhead = 1;
  clock += 3_600_000; // expire any push grace period from another case
  fixture.release = null;
  fixture.recordWorkspace = true;
  const target = { number: 34, title: "v0.34.0" };
  const metadata = { milestone: target, labels: [{ name: "nona-agent" }, { name: "nona-agent:done" }] };
  const pull = { ...pr(271), isDraft, milestone: target, evidencePending: true,
    body: "Related to #271\n\n<!-- nona-hosted-evidence -->\nAwaiting hosted validation" };
  fixture.issueMetadata = { 271: metadata };
  fixture.prs = [pull];
  fixture.releasePR = pull.url;
  return { pull, metadata };
}

for (const draft of [true, false]) {
  const state = draft ? "draft" : "ready";
  for (const kind of ["conflicts", "ci-fix"] as const) {
    test(`current ${state} hosted evidence PR permits owned ${kind} repair without promotion or merge`, async t => {
      const { pull, metadata } = hostedRepair(t, draft);
      if (kind === "conflicts") {
        pull.mergeable = "CONFLICTING";
        pull.statusCheckRollup = [];
      }
      const jobs = await releases.maintainPRs(() => false, ctx);
      assert.deepEqual(jobs.map(j => [j.issue, j.kind, j.ahead]), [[271, kind, false]]);
      assert.deepEqual(fixture.actions, []);
      // The list and REST snapshots can differ in line endings only.
      fixture.prs = [{ ...pull, body: pull.body.replaceAll("\n", "\r\n") }];
      await jobs[0].run();
      assert.deepEqual(fixture.actions, ["maintenance-claim", "prepare-workspace",
        ...(kind === "conflicts" ? ["agent:271", "stage-resolved-conflicts"] : ["comment-pr:1271", "agent:271"]),
        "verify-ci-labels", "push"]);
      assert.deepEqual(metadata.labels.map(l => l.name), ["nona-agent", "nona-agent:done"]);
      assert.equal(fixture.prs[0].isDraft, draft);
      assert.equal(fixture.prs[0].body.replaceAll("\r\n", "\n"), pull.body);
    });
  }
  test(`green ${state} hosted evidence PR waits for review even with auto-merge enabled`, async t => {
    const { pull } = hostedRepair(t, draft);
    pull.statusCheckRollup[0].conclusion = "success";
    const states: string[] = [];
    assert.deepEqual(await releases.maintainPRs(() => false, { ...ctx,
      observePR: (_pr, _issue, state) => states.push(state),
    }), []);
    assert.ok(!states.includes("ready"));
    assert.deepEqual(fixture.actions, []);
  });
}

for (const hold of ["ordinary draft", "wrong issue", "missing marker", "other repo", "other base", "later version",
  "missing queue", "missing done", "failed", "claimed", "release", "unauthorized"]) {
  test(`${hold} is ineligible for hosted evidence repair`, async t => {
    const { pull, metadata } = hostedRepair(t);
    if (hold === "ordinary draft") Object.assign(pull, { evidencePending: false, body: "Draft for review" });
    if (hold === "wrong issue") pull.body = pull.body.replace("#271", "#272");
    if (hold === "missing marker") pull.body = "Related to #271";
    if (hold === "other repo") config.repo = "40oleg/release-fixture";
    if (hold === "later version") metadata.milestone = pull.milestone = { number: 35, title: "v0.35.0" };
    if (hold === "missing queue") metadata.labels.shift();
    if (hold === "missing done") metadata.labels.pop();
    if (hold === "failed") metadata.labels.push({ name: "nona-agent:failed" });
    if (hold === "claimed") metadata.labels.push({ name: "blocked" });
    if (hold === "release") metadata.labels.push({ name: "nona-agent:release" });
    if (hold === "unauthorized") fixture.unauthorized = true;
    const base = hold === "other base" ? "nona/issue-620" : "main";
    assert.deepEqual(await releases.maintainPRs(() => false, { ...ctx, base }), []);
    assert.deepEqual(fixture.actions, []);
  });
}

for (const changed of ["body", "draft", "milestone number", "milestone title", "done label"]) {
  test(`hosted evidence repair stops before push if the ${changed} changes during work`, async t => {
    const { pull, metadata } = hostedRepair(t);
    const [job] = await releases.maintainPRs(() => false, ctx);
    fixture.duringLabels = () => {
      const live = { ...pull };
      if (changed === "body") live.body += "\nUpdated instructions";
      if (changed === "draft") live.isDraft = false;
      if (changed === "milestone number") live.milestone = { ...pull.milestone, number: 99 };
      if (changed === "milestone title") live.milestone = { ...pull.milestone, title: "v0.35.0" };
      if (changed === "done label") metadata.labels = metadata.labels.filter(l => l.name !== "nona-agent:done");
      fixture.prs = [live];
    };
    await assert.rejects(job.run(), /maintenance held/);
    assert.ok(fixture.actions.includes("verify-ci-labels"));
    assert.ok(!fixture.actions.includes("push"));
    assert.ok(metadata.labels.some(l => l.name === "blocked"));
  });
}

const maintenanceHolds = [
  ["blocked claim", { labels: [{ name: "blocked" }] }],
  ["wip claim", { labels: [{ name: "nona-agent:wip" }] }],
  ["assigned worker", { assignees: [{ login: "another-worker" }] }],
  ["closed issue", { state: "CLOSED" }],
  ["unknown state", { state: undefined }],
  ["unknown assignees", { assignees: undefined }],
  ["unknown labels", { labels: undefined }],
] as const;
for (const [name, metadata] of maintenanceHolds) {
  test(`${name} prevents maintenance job selection without resetting worker state`, async () => {
    fixture.release = null;
    fixture.prs = [pr(341)];
    fixture.issueMetadata = { 341: metadata };
    assert.deepEqual(await releases.maintainPRs(() => false, ctx), []);
    assert.deepEqual(fixture.actions, []);
  });
  test(`${name} prevents automatic merging even when CI succeeds`, async () => {
    fixture.release = null;
    config.autoMerge = true;
    fixture.prs = [pr(342, "success")];
    fixture.issueMetadata = { 342: metadata };
    assert.deepEqual(await releases.maintainPRs(() => false, ctx), []);
    assert.deepEqual(fixture.actions, []);
  });
  test(`${name} appearing after selection prevents a queued maintenance agent from starting`, async () => {
    fixture.release = null;
    fixture.prs = [{ ...pr(341), mergeable: "CONFLICTING" }];
    const jobs = await releases.maintainPRs(() => false, ctx);
    assert.equal(jobs.length, 1);
    fixture.issueMetadata = { 341: metadata };
    await jobs[0].run();
    assert.deepEqual(fixture.actions, []);
  });
  test(`${name} appearing during an agent prevents the maintenance push`, async () => {
    fixture.release = null;
    fixture.prs = [{ ...pr(341), mergeable: "CONFLICTING" }];
    fixture.afterAgent = () => {
      fixture.issueMetadata = { 341: metadata };
      // A new blocked claim means a removal/re-add or handoff, not our unchanged label.
      fixture.claimEvents!.push({ id: 4000, event: "labeled", label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() });
    };
    const jobs = await releases.maintainPRs(() => false, ctx);
    assert.equal(jobs.length, 1);
    await assert.rejects(jobs[0].run(), /maintenance held/);
    assert.deepEqual(fixture.actions, ["agent:341"]);
  });
  test(`${name} appearing during CI evaluation prevents the final automatic merge`, async () => {
    fixture.release = null;
    config.autoMerge = true;
    fixture.prs = [{ ...pr(343), statusCheckRollup: [{ status: "completed", get conclusion() {
      fixture.issueMetadata = { 343: metadata };
      return "success";
    } }] }];
    await releases.maintainPRs(() => false, ctx);
    assert.deepEqual(fixture.actions, []);
  });
}

test("a future milestone selected after queuing prevents the maintenance job from starting", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(344), mergeable: "CONFLICTING" }];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.equal(jobs.length, 1);
  fixture.issueVersions = { 344: "v0.35.0" };
  await jobs[0].run();
  assert.deepEqual(fixture.actions, []);
});
test("a worker claim arriving during worktree preparation prevents the agent from starting", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(341), mergeable: "CONFLICTING" }];
  fixture.beforePrepare = () => {
    fixture.claimEvents!.push({ id: 4000, event: "labeled", label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() });
  };
  const jobs = await releases.maintainPRs(() => false, ctx);
  await assert.rejects(jobs[0].run(), /maintenance held/);
  assert.deepEqual(fixture.actions, []);
});
test("a milestone moved to a future release during the agent prevents its push", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(345), mergeable: "CONFLICTING" }];
  fixture.afterAgent = () => { fixture.issueVersions = { 345: "v0.35.0" }; };
  const jobs = await releases.maintainPRs(() => false, ctx);
  await assert.rejects(jobs[0].run(), /maintenance held/);
  assert.deepEqual(fixture.actions, ["agent:345"]);
});
test("a milestone moved to a future release during CI evaluation prevents merging", async () => {
  fixture.release = null;
  config.autoMerge = true;
  fixture.prs = [{ ...pr(346), statusCheckRollup: [{ status: "completed", get conclusion() {
    fixture.issueVersions = { 346: "v0.35.0" };
    return "success";
  } }] }];
  await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(fixture.actions, []);
});

test("queued release issues require verified labels and milestone before dispatch", async () => {
  assert.equal(await releases.releaseGate(issue(341, "v0.34.0", "Release v0.34.0"), ilog), true);
  assert.ok(fixture.queries.includes("verify-release-metadata:341:v0.34.0:nona-agent,nona-agent:release,documentation,complex:dispatch"));
});
test("metadata failure on an already-created queued release issue blocks worker dispatch", async () => {
  fixture.metadataError = "missing required documentation label";
  logMessages.length = 0;
  assert.equal(await releases.releaseGate(issue(341, "v0.34.0", "Release v0.34.0"), ilog), false);
  assert.ok(logMessages.some(message => /dispatch is held.*missing required documentation/.test(message)));
  assert.deepEqual(fixture.actions, []);
});
test("contradictory release issue types block dispatch without claiming or removing labels", async () => {
  fixture.metadataError = "contradictory type labels";
  assert.equal(await releases.releaseGate(issue(341, "v0.34.0", "Release v0.34.0"), ilog), false);
  assert.deepEqual(fixture.actions, []);
});

test("conflict maintenance stages content resolved by an agent before checking the Git index", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(341), mergeable: "CONFLICTING" }];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.equal(jobs.length, 1);
  await jobs[0].run();
  assert.deepEqual(fixture.actions, ["agent:341", "stage-resolved-conflicts", "verify-ci-labels", "push"]);
});
test("historical and held future PRs receive no maintenance even when auto-merge is enabled", async () => {
  fixture.release = null;
  config.autoMerge = true;
  fixture.prs = [pr(286, "success"), pr(369), pr(404, "success"), pr(351, "")];
  fixture.prs[3].statusCheckRollup[0].status = "in_progress";
  assert.deepEqual(await releases.maintainPRs(() => false, ctx), []);
  assert.deepEqual(fixture.actions, []);
});
test("cached current milestone cannot authorize merging a PR moved to a future version", async () => {
  fixture.release = null;
  fixture.prs = [pr(342, "success")];
  await releases.maintainPRs(() => false, ctx); // populate the low-cost hold cache
  fixture.issueVersions = { 342: "v0.35.0" };
  config.autoMerge = true;
  await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(fixture.actions, []);
});
test("current release PR without CI cannot auto-merge after the no-CI wait expires", async () => {
  fixture.release = null;
  config.autoMerge = true;
  fixture.prs = [pr(341)];
  fixture.prs[0].statusCheckRollup = [];
  await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(fixture.actions, []);
});
for (const [name, checks] of [
  ["absent", []],
  ["all skipped", [{ status: "completed", conclusion: "skipped" }]],
  ["all neutral", [{ status: "completed", conclusion: "neutral" }]],
  ["unknown conclusion", [{ status: "completed", conclusion: "unknown" }]],
  ["unknown alongside success", [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "unknown" }]],
] as [string, any[]][]) {
  test(`auto-merge holds current implementation PR with ${name} CI evidence`, async () => {
    fixture.release = null;
    config.autoMerge = true;
    fixture.prs = [{ ...pr(343), statusCheckRollup: checks }];
    await releases.maintainPRs(() => false, ctx);
    assert.deepEqual(fixture.actions, []);
  });
}
test("successful CI may auto-merge with skipped checks alongside it", async () => {
  fixture.release = null;
  config.autoMerge = true;
  fixture.prs = [{ ...pr(343), statusCheckRollup: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "skipped" }] }];
  await releases.maintainPRs(() => false, ctx);
  assert.ok(fixture.actions.includes("merge:1343"));
  assert.ok(fixture.queries.includes("merge-version:v0.34.0"));
});
test("claimed stale current blockers stay in place even when version tending is enabled", async () => {
  config.adoptVersionIssues = true;
  fixture.members["v0.34.0"].push(member(339), member(340, "Foreign claimed blocker", "OPEN"));
  await releases.tendCurrentVersion("v0.34.0");
  assert.deepEqual(fixture.actions, []);
});
test("version tending never resets failure state on another worker's claimed blocker", async () => {
  config.adoptVersionIssues = true;
  fixture.members["v0.34.0"].push({ ...member(340, "Foreign failed blocker", "OPEN"), labels: [{ name: "nona-agent:failed" }, { name: "blocked" }] });
  await releases.tendCurrentVersion("v0.34.0");
  assert.deepEqual(fixture.actions, []);
});
test("tag alone does not close a release PR, release issue or milestone", async () => {
  fixture.release = null;
  fixture.prs = [pr(341)];
  await releases.maintainPRs(() => false, ctx);
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});
test("creating the tag waits for publication instead of closing the milestone", async () => {
  fixture.tags = ["v0.33.0"];
  fixture.release = null;
  fixture.tagSha = null;
  await releases.manageReleases("main");
  assert.ok(fixture.actions.includes("tag:v0.34.0"));
  assert.ok(!fixture.actions.some((s) => s.startsWith("close-milestone")));
});
test("done from opening a release PR cannot authorize tagging main", async () => {
  fixture.tags = ["v0.33.0"]; fixture.closingSha = null;
  fixture.members["v0.34.0"][0].labels.push({ name: "nona-agent:done" });
  await releases.manageReleases("main");
  assert.equal(fixture.taggedCommit, undefined);
});
test("a release verified without changes tags the recorded commit after main advances", async () => {
  fixture.tags = ["v0.33.0"]; fixture.closingSha = null;
  fixture.members["v0.34.0"][0].labels.push({ name: "nona-agent:done" });
  fixture.noChangeSha = "f".repeat(40);
  await releases.manageReleases("main");
  assert.equal(fixture.taggedCommit, fixture.noChangeSha);
});
test("open current blockers stay in their milestone after the release PR merged", async () => {
  fixture.tags = ["v0.33.0"];
  fixture.members["v0.34.0"].push(member(340, "Current release blocker", "OPEN"));
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, [], "a merged release PR must not move blockers to the next version or tag around them");
});
test("verified publication finalizes only the current milestone", async () => {
  await releases.manageReleases("main");
  assert.ok(fixture.actions.includes("close-milestone:34"));
  assert.ok(!fixture.actions.includes("create-release"), "the next release must wait for another poll");
});

test("real poll repairs current CI with auto-merge off and never dispatches future queue work", async () => {
  fixture.release = null;
  fixture.prs = [pr(341), pr(351)];
  fixture.queued = [issue(351, "v0.35.0"), issue(342, "v0.34.0", "Release v0.34.0")];
  fixture.metadataError = "created release issue metadata remains unverified";
  fixture.wip = [issue(340, "v0.34.0"), issue(404, "v0.35.0")];
  config.maxParallel = 2; // one free slot remains while current CI is being repaired
  config.workAhead = 0; // strict default remains available
  logMessages.length = 0;
  fixture.claimComments = [{ id: 1000, body: '<!-- nona-status {"state":"done","note":"historical bytes"} -->', user: { login: "old-worker" } }];
  const history = structuredClone(fixture.claimComments[0]);
  let refresh: (() => void) | undefined;
  let ownHeartbeatObserved = false;
  const interval = globalThis.setInterval;
  const timer = mock.method(globalThis, "setInterval", (fn: any, delay: any, ...args: any[]) => {
    if (delay === config.ghHeartbeatMin * 60_000) refresh = fn;
    return interval(fn, delay, ...args);
  });
  fixture.duringAgent = async () => {
    assert.ok(refresh);
    refresh(); // Exercise main.ts's real timer route while this maintenance job is active.
    for (let i = 0; i < 100 && !fixture.claimComments!.some(c => c.id > 1000 && c.body.includes("last activity")); i++) await pause(1);
    ownHeartbeatObserved = fixture.claimComments!.some(c => c.id > 1000 && c.body.includes("last activity"));
  };
  process.argv.push("--once");
  await import("../src/main.js");
  for (let attempt = 0; attempt < 100 && !logMessages.some((s) => s.startsWith("bye")); attempt++) await pause(10);
  timer.mock.restore();
  assert.ok(logMessages.some((s) => s.startsWith("bye")), "one-poll harness must finish");
  assert.ok(fixture.actions.includes("agent:341"), "current failed CI must receive a repair job");
  assert.ok(!fixture.actions.includes("claim:351"), "later issue must stay untouched");
  assert.ok(!fixture.actions.includes("claim:342"), "a created but unverified release issue must not reach a worker");
  assert.ok(logMessages.some(message => /release issue metadata could not be verified/.test(message)));
  assert.ok(!fixture.actions.includes("release-claim:340"), "pre-existing current claims must be preserved until explicit operator ownership verification");
  assert.ok(!fixture.actions.includes("release-claim:404"), "future claims must not be reset");
  assert.ok(!fixture.queries.includes("status:340"), "observing current work must not read its pre-existing claim status");
  assert.ok(!fixture.queries.includes("status:404"), "filter future work before recovery examines or mutates its claim");
  assert.ok(!fixture.actions.includes("status:340"), "pre-existing current claim status must not be rewritten");
  assert.ok(!fixture.actions.includes("status:404"), "pre-existing future claim status must not be rewritten");
  assert.ok(logMessages.some(message => /#340 is already wip; claim preserved; explicit operator ownership verification required before recovery/.test(message)));
  assert.ok(!fixture.actions.some((s) => s.startsWith("merge:")), "CI repair must not grant merge permission");
  assert.ok(ownHeartbeatObserved, "main heartbeat must edit the new maintenance comment");
  assert.deepEqual(fixture.claimComments![0], history);
  assert.ok(!fixture.actions.includes("status:341"), "maintenance must never fall back to generic cached status");
});

// Import a fresh controller, but retain the real dispatcher, maintenance job and claim.
// Capture its actual timer rather than calling a lookalike heartbeat in the fixture.
let controllerCase = 0;
async function withController(check: (refresh: () => void) => Promise<void>) {
  const processEvents: EventEmitter = process;
  const signals = ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"] as const;
  const listeners = signals.map(s => new Set(processEvents.listeners(s)));
  const interval = globalThis.setInterval;
  const timers: ReturnType<typeof setInterval>[] = [];
  let refresh: (() => void) | undefined;
  const timer = mock.method(globalThis, "setInterval", (fn: any, delay: any, ...args: any[]) => {
    if (delay === config.ghHeartbeatMin * 60_000) refresh = fn;
    const id = interval(fn, delay, ...args); timers.push(id); return id;
  });
  logMessages.length = 0;
  const argv = [...process.argv];
  process.argv.push("--once");
  try {
    await import(`../src/main.js?lifecycle=${++controllerCase}`);
    await until(() => !!refresh, "controller timer registered");
    await check(() => refresh!());
    await until(() => logMessages.some(s => s.startsWith("bye")), "controller finished");
  } finally {
    timer.mock.restore();
    timers.forEach(clearInterval);
    process.argv.splice(0, process.argv.length, ...argv);
    signals.forEach((s, i) => processEvents.listeners(s).forEach(fn => { if (!listeners[i].has(fn)) processEvents.removeListener(s, fn as (...args: any[]) => void); }));
  }
}
async function until(predicate: () => boolean, message: string) {
  for (let i = 0; i < 200 && !predicate(); i++) await pause(2);
  assert.ok(predicate(), message);
}

test("idle controller runs an authorized next-version issue while the current release is incomplete, without closing or merging ahead", async () => {
  fixture.release = null;
  const limit = config.maxParallel;
  config.maxParallel = 1; config.workAhead = 1;
  const later = issue(351, "v0.35.0");
  fixture.queued = [issue(350, "v0.35.0", "Release v0.35.0"), later];
  fixture.ordinary = { issue: later, comments: [], events: [] };
  let ran = false;
  fixture.duringPipeline = async () => { ran = true; };
  try {
    await withController(async () => {});
    assert.ok(ran, "advance implementation must use the idle slot");
    assert.equal(fixture.ordinary.issue.state, "OPEN");
    assert.ok(fixture.ordinary.comments.some(comment => comment.body.includes('"state":"released"')));
    assert.ok(!fixture.actions.some(action => /^(merge:|tag:|create-release)/.test(action)));
    assert.ok(!fixture.ordinary.issue.labels.some(label => label.name === "blocked" || label.name === "nona-agent:wip"));
  } finally { config.maxParallel = limit; }
});

test("advance repairs respect queue ownership and release pressure and never merge", async () => {
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    config.workAhead = 1;
    config.autoMerge = true;
    fixture.release = null;
    const labels = [{name:"nona-agent"},{name:"nona-agent:done"}];
    fixture.issueMetadata = { 386: {labels}, 387:{labels},388:{labels:[...labels,{name:"blocked"}]},389:{labels} };
    fixture.prs = [pr(386,"cancelled"),pr(387,"success"),pr(388),pr(389),pr(390)];
    const jobs = await releases.maintainPRs(()=>false,ctx);
    assert.deepEqual(jobs.map(j=>[j.issue,j.kind,j.ahead]),[[386,"retry-ci",true],[389,"ci-fix",true]]);
    fixture.prs.push({...pr(335),statusCheckRollup:[{status:"queued",conclusion:""}]});
    let pressure = false;
    assert.deepEqual(await releases.maintainPRs(()=>false,{...ctx,onPressure:()=>{pressure=true;}}),[]);
    assert.equal(pressure,true);
    assert.deepEqual(fixture.actions,[]);
  } finally { config.repo = repo; }
});
test("Nona coalesces sibling updates but keeps CI repair and existing holds", async () => {
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    fixture.release = null;
    fixture.prs = [
      { ...pr(317, "success"), integration: "stale" }, pr(318),
      { ...pr(315, "success"), mergeStateStatus: "BEHIND" },
      { ...pr(313, "success"), isDraft: true, integration: "stale" },
      { ...pr(312, "success"), integration: "stale" },
    ];
    const jobs = await releases.maintainPRs(n => n === 312, ctx);
    assert.deepEqual(jobs.map(j => [j.issue, j.kind]), [[318, "ci-fix"], [315, "update-branch"]]);
    assert.deepEqual(fixture.actions, []);
    config.autoMerge = true;
    fixture.prs.push(pr(314, "success"));
    assert.deepEqual((await releases.maintainPRs(n => n === 312, ctx)).map(j => j.kind), ["ci-fix"]);
    assert.deepEqual(fixture.actions, ["merge:1314"]);
    config.repo = repo;
    config.autoMerge = false;
    fixture.prs = [315,317].map(n => ({ ...pr(n, "success"), mergeStateStatus: "BEHIND" }));
    assert.equal((await releases.maintainPRs(() => false, ctx)).length, 2);
  } finally {
    config.repo = repo;
  }
});

test("Nona queues one owned refresh for a confirmed live base mismatch, never for a failed read", async () => {
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    config.autoMerge = true;
    fixture.release = null;
    fixture.prs = [
      { ...pr(311, "success"), mergeFailure: new Error("Live base is unavailable") },
      { ...pr(317, "success"), mergeFailure: new StaleIntegrationError() },
      { ...pr(315, "success"), mergeFailure: new StaleIntegrationError() },
    ];
    const jobs = await releases.maintainPRs(() => false, ctx);
    assert.deepEqual(jobs.map(j => [j.issue, j.kind]), [[315, "update-branch"]]);
    assert.deepEqual(fixture.actions, []);
    assert.deepEqual(fixture.claimComments ?? [], []);
  } finally { config.repo = repo; }
});

test("BEHIND selection queues an API maintenance job without any poll mutations", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(321, "success"), mergeStateStatus: "BEHIND" }];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(fixture.actions, [], "poll must never update a branch outside a worker/claim");
  assert.deepEqual(jobs.map(j => [j.issue, j.kind]), [[321, "update-branch"]]);
  assert.deepEqual(fixture.claimComments ?? [], []);
});

test("known behind PRs refresh even if checks for their previous integration are pending", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(321, "success"), mergeStateStatus: "BEHIND",
    statusCheckRollup: [{ name: "old integration", status: "in_progress" }] }];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(jobs.map(j => [j.issue, j.kind]), [[321, "update-branch"]]);
  assert.deepEqual(fixture.actions, []);
});

test("BEHIND actual controller with a full pool performs no API write or claim", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(322, "success"), mergeStateStatus: "BEHIND" }];
  const limit = config.maxParallel;
  config.maxParallel = 0;
  try {
    await withController(async () => {});
    assert.deepEqual(fixture.actions, []);
    assert.deepEqual(fixture.claimComments ?? [], []);
  } finally { config.maxParallel = limit; }
});

function behindFixture(n = 323) {
  fixture.release = null;
  fixture.recordWorkspace = true;
  fixture.workspaceEvents = [];
  fixture.apiRequests = [];
  fixture.prs = [{ ...pr(n, "success"), headRefOid: sha, mergeStateStatus: "BEHIND" }];
  fixture.remoteBase = "b".repeat(40);
  fixture.pullBase = { sha: "d".repeat(40) }; // PR comparison snapshot may lag live B0
  fixture.apiCommit = { sha: "c".repeat(40), parents: [{ sha }, { sha: fixture.remoteBase }] };
  fixture.claimComments = [
    { id: 1000, body: '<!-- nona-status {"state":"done","note":"keep original bytes"} -->', user: { login: "old-worker" } },
    { id: 1001, body: '<!-- nona-maintenance {"state":"failed"} -->', user: { login: "old-worker" } },
  ];
  fixture.duringUpdate = async (number, expected) => {
    assert.equal(number, 1000 + n); assert.equal(expected, sha);
    assert.ok(fixture.claimEvents!.some(e => e.event === "labeled" && e.actor.login === "owner"));
    fixture.prs[0].headRefOid = fixture.apiCommit.sha;
  };
}

function greenEvidence(t: TestContext) {
  const { pull, metadata } = hostedRepair(t, false);
  behindFixture(271);
  const green = { ...pull, headRefOid: sha, baseRefName: "main", baseRefOid: "d".repeat(40),
    statusCheckRollup: pr(271, "success").statusCheckRollup };
  fixture.prs = [green];
  return { green, metadata };
}

test("stale hosted evidence refreshes only through owned branch maintenance, preserving final review", async t => {
  const { green, metadata } = greenEvidence(t);
  const history = structuredClone(fixture.claimComments);
  const body = green.body;
  const states: string[] = [];
  const jobs = await releases.maintainPRs(() => false, { ...ctx,
    observePR: (_pr, _issue, state) => states.push(state),
  });
  assert.deepEqual(jobs.map(j => [j.issue, j.kind]), [[271, "update-branch"]]);
  assert.ok(states.includes("queued") && !states.includes("ready"));
  assert.deepEqual(fixture.actions, []);
  await jobs[0].run();
  assertApiOnly(history!);
  assert.equal(green.headRefOid, fixture.apiCommit.sha);
  assert.equal(green.body, body);
  assert.equal(green.isDraft, false);
  assert.deepEqual(metadata.labels.map(l => l.name), ["nona-agent", "nona-agent:done"]);
});

test("stale hosted evidence shares one live read and yields to ordinary updates", async t => {
  const { green, metadata } = greenEvidence(t);
  fixture.issueMetadata![272] = structuredClone(metadata);
  fixture.prs.push({ ...green, number: 1272, headRefName: "nona/issue-272",
    headRefOid: "9".repeat(40), body: green.body.replace("#271", "#272") });
  const selected = async () => (await releases.maintainPRs(() => false, ctx)).map(j => [j.issue, j.kind]);
  fixture.remoteBaseError = true;
  assert.deepEqual(await selected(), []);
  assert.equal(fixture.mainReads, 1);
  fixture.remoteBaseError = false;
  assert.equal((await selected()).length, 1);
  assert.equal(fixture.mainReads, 2);
  fixture.prs.push({ ...pr(321, "success"), mergeStateStatus: "BEHIND" });
  assert.deepEqual(await selected(), [[321, "update-branch"]]);
  assert.deepEqual(fixture.actions, []);
});

for (const hold of ["current", "unknown tip", "missing base", "draft", "blocked", "pending", "no success", "unverified", "incomplete"]) {
  test(`stale hosted evidence respects ${hold} hold`, async t => {
    const { green } = greenEvidence(t);
    if (hold === "current") fixture.remoteBase = green.baseRefOid;
    if (hold === "unknown tip") fixture.remoteBase = "0".repeat(40);
    if (hold === "missing base") green.baseRefOid = "0".repeat(40);
    if (hold === "draft") green.isDraft = true;
    if (hold === "blocked") green.mergeStateStatus = "BLOCKED";
    if (hold === "pending") green.statusCheckRollup[0].status = "in_progress";
    if (hold === "no success") green.statusCheckRollup[0].conclusion = "skipped";
    if (hold === "unverified") fixture.prs[0].integration = "unverified";
    if (hold === "incomplete") fixture.prs[0].incompleteChecks = true;
    assert.deepEqual(await releases.maintainPRs(() => false, ctx), []);
    assert.deepEqual(fixture.actions, []);
  });
}

function assertApiOnly(history: any[]) {
  assert.deepEqual(fixture.workspaceEvents, []);
  assert.ok(!fixture.actions.some(a => /^(agent|prepare-workspace|push|labels|status|failed|claim|release-claim|comment-pr|merge):/.test(a)));
  assert.deepEqual(fixture.claimComments!.slice(0, 2), history);
  assert.ok(fixture.apiRequests!.filter(a => a.includes("PATCH")).every(a => a.some(s => s.endsWith("/issues/comments/2002"))));
}

test("BEHIND actual scheduler reserves one slot through pending reconciliation and serializes owned heartbeat/terminal", async () => {
  behindFixture();
  const history = structuredClone(fixture.claimComments);
  fixture.prs.push({ ...pr(324, "success"), mergeStateStatus: "BEHIND" });
  let resolve!: () => void, dispatched = false;
  const pending = new Promise<void>(done => { resolve = done; });
  fixture.duringUpdate = async (number, expected) => {
    assert.equal(number, 1323); assert.equal(expected, sha);
    dispatched = true;
    await pending;
    fixture.prs[0].headRefOid = fixture.apiCommit.sha;
  };
  const limit = config.maxParallel; config.maxParallel = 1;
  try {
    await withController(async refresh => {
      await until(() => dispatched, "owned API dispatched by real worker");
      assert.equal(liveActivity.get(323)?.phase, "updating branch");
      assert.equal(fixture.claimComments!.length, 3, "second queued job cannot acquire the full slot");
      refresh();
      await pause(5);
      assert.ok(!fixture.apiRequests!.some(a => a.includes("PATCH")), "heartbeat queues behind API transition");
      assert.ok(!fixture.claimEvents!.some(e => e.event === "unlabeled"));
      resolve();
      await until(() => fixture.claimEvents!.some(e => e.event === "unlabeled"), "verified terminal and claim removal");
      refresh();
    });
  } finally { resolve(); config.maxParallel = limit; }
  assert.deepEqual(fixture.actions, ["maintenance-claim", "verify-ci-labels", `update-branch:1323:${sha}`]);
  assert.match(fixture.claimComments![2].body, /verified merge.*waiting for CI/);
  assert.match(fixture.claimComments![2].body, /"state":"done"/);
  assert.ok(!liveActivity.has(323));
  assertApiOnly(history!);
  assert.deepEqual(await releases.maintainPRs(n => n === 324, ctx), [], "verified update receives CI grace");
});

test("BEHIND actual main heartbeat has maintenance activity during claim acquisition and never generic status", async () => {
  behindFixture(325);
  const history = structuredClone(fixture.claimComments);
  let acquiring = false, resume!: () => void;
  const gate = new Promise<void>(done => { resume = done; });
  fixture.afterClaimComment = async () => { acquiring = true; await gate; };
  try {
    await withController(async refresh => {
      await until(() => acquiring, "acquisition paused");
      assert.equal(liveActivity.get(325)?.phase, "acquiring claim");
      refresh(); await pause(5);
      assert.ok(!fixture.actions.includes("status:325"));
      resume();
    });
  } finally { resume(); }
  assertApiOnly(history!);
});

for (const [name, metadata] of maintenanceHolds) {
  test(`BEHIND ${name} after poll selection prevents the execution claim/API`, async () => {
    behindFixture(326);
    const history = structuredClone(fixture.claimComments);
    const [job] = await releases.maintainPRs(() => false, ctx);
    fixture.issueMetadata = { 326: metadata };
    await job.run();
    assert.deepEqual(fixture.actions, []);
    assertApiOnly(history!);
  });
}

for (const loss of ["head", "live base", "current version", "nonce", "comment author", "event ABA", "assignee", "unknown comment"]) {
  test(`BEHIND ${loss} arriving after selection/acquisition prevents API and preserves foreign state`, async () => {
    behindFixture(328);
    const history = structuredClone(fixture.claimComments);
    const [job] = await releases.maintainPRs(() => false, ctx);
    const change = () => {
      if (loss === "head") fixture.pullHead = { sha: "e".repeat(40) };
      if (loss === "live base") fixture.remoteBase = "e".repeat(40);
      if (loss === "current version") fixture.issueVersions = { 328: "v0.35.0" };
      if (loss === "nonce") fixture.claimComments![2].body = fixture.claimComments![2].body.replace(/"nonce":"[^"]+"/, '"nonce":"foreign"');
      if (loss === "comment author") fixture.claimComments![2].user.login = "foreign";
      if (loss === "event ABA") fixture.claimEvents!.push(...["unlabeled", "labeled"].map((event, i) => ({ id: 4000 + i, event, label: { name: "blocked" }, actor: { login: "owner" }, created_at: new Date().toISOString() })));
      if (loss === "assignee") (fixture.issueMetadata![328] as any).assignees = [{ login: "foreign" }];
      if (loss === "unknown comment") fixture.claimComments!.push({ id: 9000, body: "<!-- nona-maintenance unknown -->", user: { login: "foreign" } });
    };
    if (loss === "head") change();
    else fixture.apiHook = (_args, path) => { if (path.includes("/compare/")) change(); };
    await assert.rejects(job.run());
    assert.ok(!fixture.actions.some(a => a.startsWith("update-branch:")));
    assert.ok(!fixture.claimEvents?.some(e => e.event === "unlabeled" && e.id < 4000));
    assertApiOnly(history!);
  });
}

for (const [index, outcome] of ["422", "transport", "pending timeout", "foreign merge", "terminal delivery", "terminal readback", "removal", "removal readback", "base at terminal", "foreign terminal handoff"].entries()) {
  test(`BEHIND real worker ${outcome} holds without fallback, generic history writes or workspace`, async () => {
    const n = 310 + index;
    behindFixture(n);
    const history = structuredClone(fixture.claimComments);
    if (["422", "transport"].includes(outcome)) fixture.duringUpdate = async () => { throw new Error(outcome); };
    if (outcome === "pending timeout") fixture.duringUpdate = async () => {};
    if (outcome === "foreign merge") fixture.apiCommit.parents[0].sha = "e".repeat(40);
    if (outcome === "terminal delivery") fixture.terminalError = true;
    let terminalWritten = false;
    fixture.apiHook = (args, path) => {
      if (args.includes("PATCH")) terminalWritten = true;
      if (outcome === "terminal readback" && terminalWritten && !args.includes("PATCH") && path.endsWith("/issues/comments/2002")) throw new Error("terminal readback unavailable");
      if (outcome === "removal" && args.includes("DELETE")) throw new Error("claim removal unavailable");
      if (outcome === "removal readback" && args.includes("DELETE")) fixture.claimEvents!.push({ id: 8000, event: "labeled", label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() });
    };
    fixture.onTerminal = () => {
      if (outcome === "base at terminal") fixture.remoteBase = "e".repeat(40);
      if (outcome === "foreign terminal handoff") fixture.claimEvents!.push({ id: 8000, event: "labeled", label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() });
    };
    const [job] = await releases.maintainPRs(() => false, ctx);
    await assert.rejects(job.run());
    assert.equal(fixture.actions.filter(a => a.startsWith("update-branch:")).length, 1);
    assertApiOnly(history!);
    assert.ok(!fixture.claimComments![2].body.includes('"state":"failed"'), "uncertainty cannot trigger ordinary failed-operation release");
    if (outcome !== "removal readback") assert.ok((fixture.issueMetadata![n].labels as any[]).some(l => l.name === "blocked"));
  });
}

test("BEHIND queued up-to-date no-op releases accurately with zero API/workspace/agent", async () => {
  behindFixture(330);
  const history = structuredClone(fixture.claimComments);
  fixture.apiComparison = { base_commit: { sha: fixture.remoteBase }, merge_base_commit: { sha: fixture.remoteBase }, status: "ahead", ahead_by: 1, behind_by: 0 };
  fixture.apiCommit = { sha, parents: [{ sha: fixture.remoteBase }] };
  const [job] = await releases.maintainPRs(() => false, ctx);
  await job.run();
  assert.deepEqual(fixture.actions, ["maintenance-claim"]);
  assert.match(fixture.claimComments![2].body, /already up to date.*no API write/);
  assert.match(fixture.claimComments![2].body, /"state":"released"/);
  assertApiOnly(history!);
});

test("BEHIND execution pins the fresh live target rather than the poll-time comparison snapshot", async () => {
  behindFixture(331);
  const history = structuredClone(fixture.claimComments);
  const [job] = await releases.maintainPRs(() => false, ctx);
  fixture.remoteBase = "e".repeat(40); // legitimate advance before this worker acquires
  fixture.apiCommit.parents[1].sha = fixture.remoteBase;
  await job.run();
  assert.match(fixture.claimComments![2].body, /verified merge/);
  assertApiOnly(history!);
});

for (const hold of ["busy", "draft", "future", "unknown mergeability", "unknown issue", "unavailable release"]) {
  test(`BEHIND ${hold} holds poll selection with no claim or branch mutation`, async () => {
    behindFixture(332);
    if (hold === "draft") fixture.prs[0].isDraft = true;
    if (hold === "future") fixture.issueVersions = { 332: "v0.35.0" };
    if (hold === "unknown mergeability") fixture.prs[0].mergeable = "UNKNOWN";
    if (hold === "unknown issue") fixture.issueMetadata = { 332: { state: undefined } };
    if (hold === "unavailable release") fixture.error = "tags";
    if (hold === "unavailable release") await assert.rejects(releases.maintainPRs(() => false, ctx));
    else assert.deepEqual(await releases.maintainPRs(() => hold === "busy", ctx), []);
    assert.deepEqual(fixture.actions, []);
    assert.equal(fixture.claimComments!.length, 2);
  });
}

test("BEHIND actual controller shutdown during accepted pending update retains the own claim and all history", async () => {
  behindFixture(333);
  const history = structuredClone(fixture.claimComments);
  let pending = false, resume!: () => void;
  const gate = new Promise<void>(done => { resume = done; });
  fixture.duringUpdate = async () => { pending = true; await gate; };
  try {
    await withController(async refresh => {
      await until(() => pending, "API request pending");
      refresh();
      (process.listeners("SIGTERM").at(-1) as () => void)();
      resume();
    });
  } finally { resume(); }
  assert.ok((fixture.issueMetadata![333].labels as any[]).some(l => l.name === "blocked"));
  assert.ok(!fixture.claimEvents!.some(e => e.event === "unlabeled"));
  assertApiOnly(history!);
});

for (const loss of ["foreign", "ABA", "unknown", "read-error"] as const) {
  test(`actual main heartbeat aborts a running maintenance agent on ${loss} ownership loss only`, async () => {
    fixture.release = null;
    fixture.prs = [pr(327)];
    fixture.queued = [issue(328, "v0.34.0")];
    fixture.ordinary = { issue: fixture.queued[0], comments: [], events: [] };
    fixture.workspaceEvents = [];
    config.maxParallel = 2;
    fixture.claimComments = [{ id: 1000, body: '<!-- nona-status {"state":"done","note":"keep history"} -->', user: { login: "old-worker" } }];
    const history = structuredClone(fixture.claimComments);
    let agentSignal: AbortSignal | undefined, ordinarySignal: AbortSignal | undefined;
    let agentStopped = false;
    let finishOrdinary!: () => void;
    const ordinaryDone = new Promise<void>(resolve => { finishOrdinary = resolve; });
    fixture.duringPipeline = async signal => { ordinarySignal = signal; await ordinaryDone; };
    fixture.duringAgent = async ({ signal }) => {
      agentSignal = signal;
      // The bounded fallback makes the RED run fail, rather than hanging the harness.
      await Promise.race([new Promise<void>(resolve => signal.addEventListener("abort", () => { agentStopped = true; resolve(); }, { once: true })), pause(250)]);
      fixture.ownershipReadError = false; // a later successful read must not revive permission
    };
    try {
      await withController(async refresh => {
        await until(() => !!agentSignal && !!ordinarySignal, "both workers are running");
        const ownBefore = structuredClone(fixture.claimComments);
        if (loss === "foreign") fixture.claimComments!.push({ id: 9000, body: '<!-- nona-status {"state":"working","host":"foreign","pid":999} -->', user: { login: "foreign" } });
        if (loss === "ABA") fixture.claimEvents!.push(...["unlabeled", "labeled"].map((event, i) => ({ id: 8000 + i, event, label: { name: "blocked" }, actor: { login: "owner" }, created_at: new Date().toISOString() })));
        if (loss === "unknown") fixture.issueMetadata![327].assignees = undefined;
        if (loss === "read-error") fixture.ownershipReadError = true;
        const afterHandoff = structuredClone(fixture.claimComments);
        refresh();
        await until(() => agentStopped, "owned heartbeat must stop the running agent before completion");
        assert.equal(agentSignal!.aborted, true);
        assert.equal(ordinarySignal!.aborted, false, "ownership loss must not abort the ordinary worker");
        await until(() => fixture.actions.includes("status:328"), "ordinary worker heartbeat still refreshes");
        assert.deepEqual(fixture.claimComments, afterHandoff, "no terminal write may touch foreign or historical state");
        assert.deepEqual(fixture.claimComments!.slice(0, ownBefore!.length), ownBefore);
        assert.deepEqual(fixture.claimComments!.slice(0, 1), history);
        assert.ok(!fixture.workspaceEvents!.includes("commit"));
        assert.ok(!fixture.workspaceEvents!.includes("remove"));
        assert.ok(!fixture.actions.includes("push"));
        assert.ok((fixture.issueMetadata![327].labels as any[]).some(l => l.name === "blocked"));
        refresh(); // a late/queued timer cannot revive the held maintenance attempt
        finishOrdinary();
      });
      assert.equal(liveActivity.size, 0);
    } finally { finishOrdinary(); fixture.ownershipReadError = false; }
  });
}

test("controller shutdown aborts the running maintenance attempt signal", async () => {
  fixture.release = null;
  fixture.prs = [pr(329)];
  config.maxParallel = 1;
  let signal: AbortSignal | undefined, stopped = false;
  fixture.duringAgent = async options => {
    signal = options.signal;
    await Promise.race([new Promise<void>(resolve => signal!.addEventListener("abort", () => { stopped = true; resolve(); }, { once: true })), pause(250)]);
  };
  await withController(async () => {
    await until(() => !!signal, "maintenance agent started");
    const stop = process.listeners("SIGTERM").at(-1)!;
    (stop as () => void)();
    await until(() => stopped, "shutdown must reach the maintenance agent");
    assert.equal(signal!.aborted, true);
  });
  assert.ok(!fixture.actions.includes("push"));
});

test("actual main heartbeat ownership loss during maintenance preparation prevents any agent or publication", async () => {
  fixture.release = null; fixture.prs = [pr(326)]; fixture.workspaceEvents = []; config.maxParallel = 1;
  let preparing = false, resume!: () => void;
  const prepared = new Promise<void>(resolve => { resume = resolve; });
  fixture.duringPrepare = async () => { preparing = true; await prepared; };
  try {
    await withController(async refresh => {
      await until(() => preparing, "preparation started under an owned claim");
      fixture.issueMetadata![326].assignees = [{ login: "foreign" }];
      refresh();
      await until(() => logMessages.some(s => s.includes("status update failed")), "owned preparation heartbeat rejected");
      fixture.issueMetadata![326].assignees = []; // recovery cannot undo the observed loss
      resume();
    });
    assert.deepEqual(fixture.workspaceEvents, ["prepare"]);
    assert.ok(!fixture.actions.includes("agent:326")); assert.ok(!fixture.actions.includes("push"));
    assert.ok((fixture.issueMetadata![326].labels as any[]).some(l => l.name === "blocked"));
  } finally { resume(); }
});

test("maintenance acquisition and queued terminal heartbeats never abort or revive healthy released work", async () => {
  fixture.release = null; fixture.prs = [pr(325)];
  const shutdown = new AbortController();
  const [job] = await releases.maintainPRs(() => false, { ...ctx, signal: shutdown.signal });
  await job.heartbeat("before execution");
  let signal: AbortSignal | undefined, queued: Promise<void> | undefined;
  fixture.duringAgent = async options => { signal = options.signal; await job.heartbeat("healthy running"); };
  fixture.onTerminal = () => { queued = job.heartbeat("queued behind terminal"); };
  await job.run(); await queued;
  const delivered = structuredClone(fixture.claimComments);
  await job.heartbeat("after release");
  shutdown.abort();
  assert.equal(signal!.aborted, false, "a settled attempt must detach its shutdown listener");
  assert.deepEqual(fixture.claimComments, delivered);
  assert.match(fixture.claimComments!.at(-1)!.body, /"state":"done"/);
  assert.ok(!(fixture.issueMetadata![325].labels as any[]).some(l => l.name === "blocked"));
});

test.after(() => {
  now.mock.restore();
  assert.ok(resolve(directory).startsWith(tempRoot + sep + "nona-release-order-"));
  assert.equal(realpathSync(directory).toLowerCase(), resolve(directory).toLowerCase());
  const check = (path: string) => {
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      assert.equal(lstatSync(child).isSymbolicLink(), false);
      if (entry.isDirectory()) check(child);
    }
  };
  check(directory);
  rmSync(directory, { recursive: true });
});

for (const kind of ["conflicts", "ci-fix"] as const) {
  test(`${kind} acquires a fresh owned claim before workspace preparation or agent work`, async () => {
    fixture.release = null;
    fixture.recordWorkspace = true;
    const n = kind === "conflicts" ? 347 : 348;
    fixture.prs = [{ ...pr(n), ...(kind === "conflicts" ? { mergeable: "CONFLICTING" } : {}) }];
    const jobs = await releases.maintainPRs(() => false, ctx);
    await jobs[0].run();
    assert.ok(fixture.actions.includes("maintenance-claim"), "maintenance ran without its own new claim");
    assert.ok(fixture.actions.indexOf("maintenance-claim") < fixture.actions.indexOf("prepare-workspace"));
    assert.ok(fixture.actions.indexOf("prepare-workspace") < fixture.actions.indexOf(`agent:${n}`));
  });
}


for (const [index, outcome] of (["held", "failed", "cancelled", "push-failed", "terminal-failed", "published", "unconfirmed-agent-exit"] as const).entries()) {
  test(`${outcome} maintenance ${outcome === "published" ? "cleans verified published" : "retains unpublished/uncertain"} workspace`, async () => {
    fixture.release = null;
    const n = 310 + index;
    fixture.prs = [{ ...pr(n), mergeable: "CONFLICTING" }];
    fixture.workspaceEvents = [];
    logMessages.length = 0;
    const abort = new AbortController();
    if (outcome === "held") fixture.afterAgent = () => {
      fixture.claimEvents!.push({ id: 5000, event: "labeled", label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() });
    };
    if (outcome === "failed") fixture.agentResult = { ok: false, text: "fixture agent failure" };
    if (outcome === "unconfirmed-agent-exit")
      fixture.agentResult = { ok: false, stop: "billing", error: "cleanup_failed", text: "tree PID 3151 unverified" };
    if (outcome === "cancelled") fixture.afterAgent = () => abort.abort();
    if (outcome === "push-failed") fixture.pushError = true;
    if (outcome === "terminal-failed") fixture.terminalError = true;
    const jobs = await releases.maintainPRs(() => false, { ...ctx, signal: abort.signal });
    assert.equal(jobs.length, 1);
    if (outcome === "published") {
      await jobs[0].run();
      assert.deepEqual(fixture.workspaceEvents, ["prepare", "commit", "remove"]);
    } else {
      if (outcome === "unconfirmed-agent-exit") await assert.rejects(jobs[0].run(), /PID 3151/);
      else await assert.rejects(jobs[0].run());
      assert.ok(!fixture.workspaceEvents.includes("remove"));
      assert.ok(logMessages.some(message => message.includes(`work retained at ${directory}`)));
      if (outcome === "held" || outcome === "terminal-failed" || outcome === "unconfirmed-agent-exit") {
        assert.ok((fixture.issueMetadata![n].labels as { name: string }[]).some(l => l.name === "blocked"));
      }
      if (["held", "failed", "cancelled"].includes(outcome)) assert.ok(!fixture.workspaceEvents.includes("commit"));
    }
  });
}

test("claim handoff during asynchronous CI labels holds maintenance publication and keeps committed work", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(316), mergeable: "CONFLICTING" }];
  fixture.workspaceEvents = [];
  fixture.duringLabels = () => fixture.claimEvents!.push({ id: 6000, event: "labeled", label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() });
  const [job] = await releases.maintainPRs(() => false, ctx);
  await assert.rejects(job.run(), /maintenance held/);
  assert.deepEqual(fixture.workspaceEvents, ["prepare", "commit"]);
  assert.ok(!fixture.actions.includes("push"));
  assert.ok((fixture.issueMetadata![316].labels as { name: string }[]).some(l => l.name === "blocked"));
});

for (const outcome of ["merged", "attempts-exhausted"]) {
  test(`PR polling ${outcome} never patches a historical worker status`, async () => {
    fixture.release = null;
    fixture.prs = [pr(317, outcome === "merged" ? "success" : "failure")];
    config.autoMerge = true;
    config.ciFixAttempts = outcome === "attempts-exhausted" ? 1 : 0;
    if (outcome === "attempts-exhausted") fixture.ciAttempts = 1;
    await releases.maintainPRs(() => false, ctx);
    assert.ok(!fixture.actions.some(a => a.startsWith("status:")), "polling has no owned new comment to edit");
    assert.ok(!fixture.actions.some(a => a.startsWith("labels:")), "maintenance preserves historical DONE/FAILED labels");
  });
}

for (const ref of ["head", "base", "unknown-head"]) {
  test(`live remote ${ref} change during labels holds publication and claim cleanup despite stale PR metadata`, async () => {
    fixture.release = null;
    fixture.prs = [{ ...pr(318), mergeable: "CONFLICTING" }];
    fixture.workspaceEvents = [];
    fixture.duringLabels = () => {
      if (ref === "base") fixture.remoteBase = "f".repeat(40);
      else fixture.remoteHead = ref === "unknown-head" ? "" : "f".repeat(40);
    };
    const [job] = await releases.maintainPRs(() => false, ctx);
    await assert.rejects(job.run(), /head\/base changed or unavailable/);
    assert.deepEqual(fixture.workspaceEvents, ["prepare", "commit"]);
    assert.ok(!fixture.actions.includes("push"));
    assert.ok((fixture.issueMetadata![318].labels as { name: string }[]).some(l => l.name === "blocked"));
  });
}

// Observed PR603 relationship: comparison metadata is historical even though the
// exact source head and live target tip are both known. Only external boundaries
// are mocked; selection -> branchJob -> MaintenanceClaim and publication stay real.
const observedHead = "b44f06be3c953feab64ad2ac03373c47e36e962b";
const comparisonBase = "69efefd6ea2c457db3bb0a1f8ef22f51305b3955";
const liveBase = "aa304dc4627b632c2a5ee219a01338f5a5ebb3c4";
function observedMaintenance(kind: "conflicts" | "ci-fix" = "ci-fix") {
  clock += 3_600_000; // independent attempts, beyond publication grace/caches
  fixture.release = null;
  fixture.prs = [{ ...pr(303), headRefOid: observedHead,
    ...(kind === "conflicts" ? { mergeable: "CONFLICTING" } : {}) }];
  fixture.pullBase = { sha: comparisonBase };
  fixture.remoteBase = liveBase;
  fixture.remoteHead = observedHead;
  fixture.workspaceEvents = [];
  fixture.recordWorkspace = true;
}
const stillClaimed = () => (fixture.issueMetadata![303].labels as { name: string }[]).some(l => l.name === "blocked");

for (const kind of ["conflicts", "ci-fix"] as const) {
  test(`live-base ${kind}: older comparison snapshot acquires at execution before workspace and completes`, async () => {
    observedMaintenance(kind);
    fixture.remoteBase = comparisonBase;
    const [job] = await releases.maintainPRs(() => false, ctx);
    // Advance main after selection: acquisition must capture execution-time live tip.
    fixture.remoteBase = liveBase;
    fixture.beforePrepare = () => {
      assert.ok(stillClaimed());
      assert.match(fixture.claimComments!.at(-1)!.body, /"state":"working"/);
    };
    await job.run();
    assert.ok(fixture.actions.indexOf("maintenance-claim") < fixture.actions.indexOf("prepare-workspace"));
    assert.ok(fixture.actions.includes("agent:303"));
    assert.ok(fixture.actions.includes("push"));
    assert.deepEqual(fixture.workspaceEvents, ["prepare", "commit", "remove"]);
    assert.equal(stillClaimed(), false);
    assert.match(fixture.claimComments!.at(-1)!.body, /"state":"done"/);
  });
}

test("live-base comparison snapshot refreshes throughout acquisition, agent, labels, terminal and cleanup while live tip stays owned", async () => {
  observedMaintenance();
  fixture.afterClaimComment = () => { fixture.pullBase!.sha = liveBase; };
  fixture.afterClaimLabel = () => { fixture.pullBase!.sha = comparisonBase; };
  fixture.afterAgent = () => { fixture.pullBase!.sha = "d".repeat(40); };
  fixture.duringLabels = () => { fixture.pullBase!.sha = liveBase; };
  fixture.onTerminal = () => { fixture.pullBase!.sha = comparisonBase; };
  fixture.beforeCleanup = () => { fixture.pullBase!.sha = liveBase; };
  const [job] = await releases.maintainPRs(() => false, ctx);
  await job.run();
  assert.ok(fixture.actions.includes("push"));
  assert.deepEqual(fixture.workspaceEvents, ["prepare", "commit", "remove"]);
  assert.equal(stillClaimed(), false);
});

for (const [name, alter] of [
  ["advanced", () => { fixture.remoteBase = "f".repeat(40); }],
  ["removed", () => { fixture.remoteBase = ""; }],
  ["malformed", () => { fixture.remoteBase = "not-a-sha"; }],
  ["unknown read", () => { fixture.remoteBaseError = true; }],
] as [string, () => void][]) {
  for (const phase of ["initial", "comment", "claim-label", "ci-labels", "terminal", "cleanup"] as const) {
    const title = phase === "initial" && name === "advanced"
      ? "live-base valid advanced tip is pinned at acquisition"
      : `live-base ${name} at ${phase} holds the real job before unsafe publication/cleanup`;
    test(title, async () => {
      observedMaintenance();
      if (phase === "initial") alter();
      if (phase === "comment") fixture.afterClaimComment = alter;
      if (phase === "claim-label") fixture.afterClaimLabel = alter;
      if (phase === "ci-labels") fixture.duringLabels = alter;
      if (phase === "terminal") fixture.onTerminal = alter;
      if (phase === "cleanup") fixture.beforeCleanup = alter;
      const [job] = await releases.maintainPRs(() => false, ctx);
      // A different valid initial live tip is legitimate and pinned for this run.
      if (phase === "initial" && name === "advanced") {
        await job.run();
        assert.deepEqual(fixture.workspaceEvents, ["prepare", "commit", "remove"]);
        return;
      }
      await assert.rejects(job.run(), /maintenance held|live target read unavailable/);
      assert.ok(!fixture.workspaceEvents!.includes("remove"));
      if (["initial", "comment", "claim-label"].includes(phase)) {
        assert.deepEqual(fixture.workspaceEvents, []);
        assert.ok(!fixture.actions.includes("agent:303"));
      }
      if (!["terminal", "cleanup"].includes(phase)) assert.ok(!fixture.actions.includes("push"));
      if (phase === "initial") assert.equal(fixture.claimComments?.length ?? 0, 0);
      if (["claim-label", "ci-labels", "terminal"].includes(phase)) assert.ok(stillClaimed());
      if (phase === "cleanup") assert.equal(stillClaimed(), false, "release was verified before the final cleanup guard failed");
    });
  }
}

for (const [name, alter] of [
  ["target ref", () => { fixture.pullBase!.ref = "other"; }],
  ["target repo", () => { fixture.pullBase!.repo = { full_name: "foreign/repo" }; }],
  ["unknown target repo", () => { fixture.pullBase!.repo = undefined; }],
  ["unknown comparison SHA", () => { fixture.pullBase!.sha = undefined; }],
  ["malformed comparison SHA", () => { fixture.pullBase!.sha = "unknown"; }],
  ["source ref", () => { fixture.pullHead = { ref: "other" }; }],
  ["source repo", () => { fixture.pullHead = { repo: { full_name: "foreign/repo" } }; }],
  ["source metadata head", () => { fixture.pullHead = { sha: "e".repeat(40) }; }],
  ["source live head", () => { fixture.remoteHead = "e".repeat(40); }],
  ["unknown source live head", () => { fixture.remoteHead = ""; }],
] as [string, () => void][]) {
  for (const phase of ["initial", "ci-labels"] as const) {
    test(`live-base ${name} mismatch at ${phase} remains held`, async () => {
      observedMaintenance();
      if (phase === "initial") alter(); else fixture.duringLabels = alter;
      const [job] = await releases.maintainPRs(() => false, ctx);
      await assert.rejects(job.run(), /maintenance held/);
      assert.ok(!fixture.actions.includes("push"));
      assert.ok(!fixture.workspaceEvents!.includes("remove"));
      if (phase === "initial") {
        assert.deepEqual(fixture.workspaceEvents, []);
        assert.equal(fixture.claimComments?.length ?? 0, 0);
      } else assert.ok(stillClaimed());
    });
  }
}

for (const kind of ["advanced", "removed", "malformed", "unknown read"] as const) {
  test(`live-base ${kind} heartbeat abort is sticky after the target read recovers`, async () => {
    observedMaintenance();
    const [job] = await releases.maintainPRs(() => false, ctx);
    fixture.duringAgent = async ({ signal }) => {
      if (kind === "unknown read") fixture.remoteBaseError = true;
      else fixture.remoteBase = kind === "advanced" ? "f".repeat(40) : kind === "removed" ? "" : "unknown";
      await assert.rejects(job.heartbeat("live target uncertainty"));
      assert.equal(signal.aborted, true);
      fixture.remoteBase = liveBase; fixture.remoteBaseError = false;
      await assert.rejects(job.heartbeat("must remain held"));
    };
    await assert.rejects(job.run());
    assert.deepEqual(fixture.workspaceEvents, ["prepare"]);
    assert.ok(!fixture.actions.includes("push"));
    assert.ok(stillClaimed());
    assert.match(fixture.claimComments!.at(-1)!.body, /"state":"working"/);
  });
}

for (const kind of ["ci-fix", "conflicts"] as const) {
  test(kind + " agents receive the same checkout and publication restrictions", async () => {
    observedMaintenance(kind);
    const [job] = await releases.maintainPRs(() => false, ctx);
    let instructions = "";
    fixture.duringAgent = async ({ prompt }) => { instructions = prompt; };
    await job.run();
    assert.match(instructions, /never read, list, write or execute files outside this worktree/i);
    assert.match(instructions, /do not stage, commit, push/i);
  });
}

test("an ordinary heartbeat stops only the worker whose claim was handed off", async () => {
  fixture.release = null;
  fixture.prs = [pr(319)];
  fixture.queued = [issue(320, "v0.34.0")];
  fixture.ordinary = { issue: fixture.queued[0], comments: [], events: [] };
  config.maxParallel = 2;
  let worker: AbortSignal | undefined, maintenance: AbortSignal | undefined;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  fixture.duringAgent = async ({ signal }) => { maintenance = signal; await gate; };
  fixture.duringPipeline = async signal => { worker = signal; await gate; };
  try {
    await withController(async refresh => {
      await until(() => !!worker && !!maintenance, "both workers started");
      const claim = fixture.ordinary!;
      claim.comments.at(-1)!.body += " claimed by another worker";
      const foreign = structuredClone(claim.comments);
      refresh();
      await until(() => logMessages.some(m => m.includes("status update failed")), "ordinary heartbeat rejected");
      assert.equal(worker!.aborted, true);
      assert.equal(maintenance!.aborted, false);
      assert.deepEqual(claim.comments, foreign);
      resume();
    });
    assert.ok(fixture.ordinary.issue.labels.some(l => l.name === "blocked"));
    assert.equal(fixture.ordinary.issue.state, "OPEN");
    assert.ok(fixture.actions.includes("push"));
  } finally { resume(); }
});

test("overlapping timer ticks coalesce per worker without blocking other work", async () => {
  fixture.release = null;
  fixture.queued = [issue(322, "v0.34.0")];
  fixture.ordinary = { issue: fixture.queued[0], comments: [], events: [] };
  let running = false, finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  fixture.duringPipeline = async () => { running = true; await gate; };
  try {
    await withController(async refresh => {
      await until(() => running, "ordinary worker started");
      refresh(); refresh(); refresh();
      await until(() => fixture.actions.includes("status:322"), "heartbeat happened");
      finish();
    });
    assert.equal(fixture.actions.filter(a => a === "status:322").length, 1);
    assert.equal(fixture.ordinary.issue.state, "CLOSED");
  } finally { finish(); }
});

test("one idle poll shares release selection and avoids authorization traffic for future versions", async () => {
  fixture.release = null;
  fixture.queued = Array.from({length: 100}, (_, n) => issue(600 + n, "v0.35.0"));
  await withController(async () => {});
  assert.equal(fixture.queries.filter(q => q === "milestones").length, 1);
  assert.equal(fixture.queries.filter(q => q.startsWith("authorize:")).length, 0);
  assert.deepEqual(fixture.actions, []);
});

test("a cold current PR needs just one live issue lookup for selection", async () => {
  fixture.release = null;
  fixture.prs = [pr(291)];
  assert.equal((await releases.maintainPRs(() => false, ctx)).length, 1);
  assert.equal(fixture.queries.filter(q => q === "issue:291").length, 1);
});

test("maintenance without a distinct claim label cannot consume the only worker slot", async () => {
  const original = config.claimLabel;
  try {
    config.claimLabel = "";
    fixture.release = null;
    fixture.prs = [pr(292), {...pr(293), mergeable: "CONFLICTING"}, {...pr(294, "success"), mergeStateStatus: "BEHIND"}];
    assert.deepEqual(await releases.maintainPRs(() => false, ctx), []);
    assert.deepEqual(fixture.actions, []);
  } finally { config.claimLabel = original; }
});

test("a retained worktree cannot starve other repairs or require a repeated maintenance claim", async () => {
  fixture.release = null;
  fixture.prs = [pr(295), {...pr(296), mergeable: "CONFLICTING"}, pr(297),
    {...pr(298, "success"), mergeStateStatus: "BEHIND"}];
  fixture.retained = [295, 296, 298];
  logMessages.length = 0;
  for (let poll = 0; poll < 2; poll++) {
    const jobs = await releases.maintainPRs(() => false, ctx);
    assert.deepEqual(jobs.map(j => j.issue), [297, 298], "API updates do not use a worktree");
  }
  assert.equal(logMessages.filter(s => s.includes("retained worktree for 295")).length, 1);
  assert.equal(fixture.actions.length, 0);
  fixture.retained = [];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(jobs.map(j => j.issue), [295, 296, 297, 298]);
});

test("new work cannot be assigned to an open but already tagged milestone", async () => {
  fixture.members["v0.34.0"] = [member(111)];
  const queued = { ...issue(344, "v0.34.0"), milestone: null };
  fixture.issueMetadata = {344: {milestone: null}};
  assert.equal(await releases.ensureMilestone(queued, ilog), "v0.35.0");
  assert.equal(fixture.queries.filter(s => s === "issues").length, 1);
});

test("a release issue is not created while the milestone still has an open PR", async () => {
  fixture.tags = ["v0.33.0"];
  fixture.members["v0.34.0"] = [member(222)];
  fixture.openMembership = "open-pr";
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});

test("a leftover claim label cannot reopen verified, closed release history", async () => {
  const historical = member(284);
  historical.labels.push({ name: "blocked" });
  fixture.members["v0.34.0"].push(historical);
  fixture.milestones[1].closed_issues++;
  fixture.milestones[1].state = "closed";
  fixture.members["v0.35.0"] = [member(351)];
  assert.equal(await releases.currentVersion(), "v0.35.0");
  await releases.manageReleases("main");
  assert.equal(fixture.createdReleaseMilestone, "v0.35.0");
  assert.deepEqual(fixture.actions, ["create-release"]);
  assert.deepEqual(historical.labels, [{ name: "blocked" }]);
});

test("a bare claim still prevents milestone closure and tagging", async () => {
  fixture.members["v0.34.0"][0].labels.push({ name: "blocked" });
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
  fixture.milestones[1].state = "closed";
  fixture.tags = ["v0.33.0"];
  assert.equal(await releases.currentVersion(), "v0.34.0");
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});

test("a closed issue with a pending claim blocks both tagging and advancement", async () => {
  fixture.members["v0.34.0"][0].labels.push({name:"nona-agent:wip"});
  fixture.milestones[1].state = "closed";
  assert.equal(await releases.currentVersion(), "v0.34.0");
  fixture.tags = ["v0.33.0"];
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});

test("a malformed issue state is never treated as proof of completion", async () => {
  fixture.members["v0.34.0"][0].state = "unknown";
  fixture.milestones[1].state = "closed";
  assert.equal(await releases.currentVersion(), "v0.34.0");
  fixture.tags = ["v0.33.0"];
  await releases.manageReleases("main");
  assert.deepEqual(fixture.actions, []);
});

test("the release gate waits until a closed blocker's worker releases the claim", async () => {
  fixture.members["v0.34.0"].push({ ...member(300), labels: [{name:"blocked"}] });
  assert.equal(await releases.releaseGate(issue(341, "v0.34.0", "Release v0.34.0"), ilog), false);
});

test("an existing release issue waits for open milestone PRs before dispatch", async () => {
  fixture.openMembership = "open-pr";
  let reason = "";
  assert.equal(await releases.releaseGate(issue(341, "v0.34.0", "Release v0.34.0"), ilog, s => { reason = s; }), false);
  assert.match(reason, /#919/);
  assert.ok(!fixture.queries.some(q => q.startsWith("verify-release-metadata:")));
  fixture.releasePR = "https://github.com/40oleg/release-fixture/pull/919";
  assert.equal(await releases.releaseGate(issue(341, "v0.34.0", "Release v0.34.0"), ilog), true,
    "an existing release PR for this very issue does not block resuming it");
});

test("inactive approval prevents scheduling, and withdrawal during maintenance stops publication", async () => {
  observedMaintenance();
  fixture.unauthorized = true;
  assert.deepEqual(await releases.maintainPRs(() => false, ctx), []);
  fixture.unauthorized = false;
  const approval = fixture.approval = { id: 71, login: "owner", body: "/nona approve" };
  fixture.claimComments = [{ id: approval.id, user: { login: approval.login }, body: approval.body }];
  fixture.afterAgent = () => { fixture.claimComments![0].body = "withdrawn"; };
  const [job] = await releases.maintainPRs(() => false, ctx);
  await assert.rejects(job.run(), /approval changed/);
  assert.ok(stillClaimed());
  assert.ok(!fixture.actions.includes("push"));
});

test("a retained repair is reported as blocked instead of remaining queued on the dashboard", async () => {
  fixture.prs = [pr(277)];
  fixture.retained = [277];
  const states: string[] = [];
  const jobs = await releases.maintainPRs(() => false, { ...ctx, observePR: (_pr, _n, state) => states.push(state) });
  assert.deepEqual(jobs, []);
  assert.equal(states.at(-1), "blocked");
});

test("cancelled CI uses a fresh maintenance claim, without needing a workspace or dispatching in the poll", async () => {
  fixture.release = null;
  fixture.prs = [pr(289, "cancelled")];
  fixture.retained = [289];
  fixture.recordWorkspace = true;
  const [job] = await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(fixture.actions, []);
  assert.equal(job.kind, "retry-ci");
  await job.run();
  assert.deepEqual(fixture.actions, ["maintenance-claim", "rerun:" + fixture.prs[0].headRefOid]);
  assert.deepEqual(fixture.issueMetadata![289].labels, [{ name: "nona-agent" }]);
});

test("a CI repair without a new commit does not claim a successful publication or start a push loop", async () => {
  observedMaintenance();
  fixture.unchanged = true;
  const [job] = await releases.maintainPRs(() => false, ctx);
  await assert.rejects(job.run(), /no new commit/i);
  assert.ok(!fixture.actions.includes("push"));
  assert.match(fixture.claimComments!.at(-1)!.body, /"state":"failed"/);
  assert.equal(stillClaimed(), false);
  assert.ok(!fixture.workspaceEvents!.includes("remove"));
});

test("an owned heartbeat during push waits for the controller to verify its new commit", async () => {
  observedMaintenance();
  const [job] = await releases.maintainPRs(() => false, ctx);
  let heartbeat: Promise<void> | undefined, failure: unknown;
  fixture.duringPush = async () => {
    heartbeat = job.heartbeat("publishing").catch(error => { failure = error; });
    // Let a non-serialized heartbeat observe the new remote while push is still returning.
    await pause(0);
  };
  await job.run();
  assert.ok(heartbeat);
  await heartbeat;
  assert.equal(failure, undefined);
  assert.match(fixture.claimComments!.at(-1)!.body, /"state":"done"/);
  assert.equal(stillClaimed(), false);
});

function pendingRetry() {
  config.adoptVersionIssues = true;
  fixture.members["v0.34.0"].push({ ...member(340, "Retry candidate", "OPEN"),
    labels: [{ name: "nona-agent:failed" }, { name: "nona-agent" }] });
  fixture.retryMetadata = { assignees: [], labels: ["nona-agent", "nona-agent:failed"] };
}

for (const label of ["nona-agent:wip", "nona-agent:done", "blocked"]) {
  test("version retries respect the live " + label + " state", async () => {
    pendingRetry();
    fixture.retryMetadata!.labels = ["nona-agent", "nona-agent:failed", label];
    await releases.tendCurrentVersion("v0.34.0");
    assert.deepEqual(fixture.actions, []);
  });
}

test("version retries keep the failed label and retry budget when a workspace needs an operator", async () => {
  pendingRetry();
  fixture.retained = [340];
  await releases.tendCurrentVersion("v0.34.0");
  assert.equal(fixture.actions.length, 0);
  fixture.retained = [];
  await releases.tendCurrentVersion("v0.34.0");
  assert.deepEqual(fixture.actions.map(s => s.split(":")[0]), ["comment", "labels"]);
});

test("version retries do not clear a failure if the issue moved during the retry comment", async () => {
  pendingRetry();
  fixture.retryComment = () => { fixture.retryMetadata!.milestone = "v0.35.0"; };
  await releases.tendCurrentVersion("v0.34.0");
  assert.ok(!fixture.actions.includes("labels:340"));
});

test("a missing retry receipt cannot cause uncounted retries", async () => {
  pendingRetry();
  fixture.retryComment = () => { throw new Error("HTTP 503"); };
  await assert.rejects(releases.tendCurrentVersion("v0.34.0"), /503/);
  assert.deepEqual(fixture.actions, []);
});

for (const status of [{ state: "CLOSED" }, { milestone: "v0.35.0" }, { labels: ["nona-agent:wip"] }]) {
  test("automatic adoption respects live metadata " + JSON.stringify(status), async () => {
    config.adoptVersionIssues = true;
    fixture.members["v0.34.0"].push(member(340, "Candidate", "OPEN"));
    fixture.retryMetadata = { assignees: [], labels: [], ...status };
    await releases.tendCurrentVersion("v0.34.0");
    assert.deepEqual(fixture.actions, []);
  });
}
