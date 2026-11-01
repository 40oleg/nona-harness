import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const directory = mkdtempSync(join(tmpdir(), "nona-release-order-"));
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
  issueVersions?: Record<number, string>;
  createdReleaseMilestone?: string;
  createdReleaseLabels?: string[];
  metadataError?: string;
  issueMetadata?: Record<number, Record<string, unknown>>;
  afterAgent?: () => void;
  beforeMergeBase?: () => void;
  openMembership?: "open-pr" | "malformed";
  wip?: ReturnType<typeof issue>[];
  actions: string[]; queries: string[];
};
let fixture: Fixture;
let clock = Date.now();
const now = mock.method(Date, "now", () => clock);
const action = (name: string) => async (...args: any[]) => { fixture.actions.push(`${name}:${args[0]}`); };
const checkError = (operation: string) => {
  fixture.queries.push(operation);
  if (fixture.error === operation) throw new Error(`HTTP 503: ${operation} unavailable`);
};
const isFailed = (c: any) => ["failure", "cancelled", "timed_out"].includes(c.conclusion);
const logMessages: string[] = [];
const ilog = { info: (s: string) => logMessages.push(s), warn: (s: string) => logMessages.push(s), error: (s: string) => logMessages.push(s) };

// Mock only external boundaries. The real version selector, dispatcher, PR maintenance and
// release finalizer run together, without gh, git, a model process or repository mutations.
mock.module("../src/github.ts", { namedExports: {
  listTags: async () => { checkError("tags"); return fixture.tags; },
  listMilestones: async (state = "open") => { checkError("milestones"); return fixture.milestones.filter((m) => state === "all" || m.state === state); },
  issuesInMilestone: async (title: string) => { checkError("issues"); return fixture.members[title] ?? []; },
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
    return { ...issue(n, fixture.issueVersions?.[n] ?? (n === 286 || n === 369 ? "v0.33.0" : n >= 350 ? "v0.35.0" : "v0.34.0"), n === 341 ? "Release v0.34.0" : "Implementation"), ...fixture.issueMetadata?.[n] };
  },
  listHarnessPRs: async () => fixture.prs,
  isFailed, isPending: (c: any) => c.status !== "completed", isCancelled: (c: any) => c.conclusion === "cancelled",
  cancelPending: async () => { fixture.actions.push("cancel"); return 1; },
  countPRComments: async () => 0,
  mergePR: async (pr: any) => { fixture.actions.push(`merge:${pr.number}`); },
  updateStatus: action("status"), setLabels: action("labels"), commentPR: action("comment-pr"),
  closePR: action("close-pr"), closeIssue: action("close-issue"),
  closeMilestone: async (n: number) => { fixture.actions.push(`close-milestone:${n}`); fixture.milestones.find((m) => m.number === n)!.state = "closed"; },
  releaseBuildRunning: async () => false, rerunCancelled: async () => 0,
  commitDate: async () => Date.now() - 3_600_000, updateBranch: action("update-branch"),
  closingMergeCommit: async () => sha, comment: action("comment"),
  createIssue: async (_title: string, _body: string, _labels: string[], milestone?: string) => {
    fixture.actions.push("create-release"); fixture.createdReleaseMilestone = milestone; fixture.createdReleaseLabels = _labels; return 900;
  },
  setMilestone: action("move-milestone"),
  ensureLabels: async () => {}, trustedUsers: async () => new Set(["owner"]), listWip: async () => fixture.wip ?? [],
  ensureIssueMetadata: async (number: number, required: string[], milestone: string, mode: string) => {
    fixture.queries.push(`verify-release-metadata:${number}:${milestone}:${required.join(",")}:${mode}`);
    if (fixture.metadataError) throw new Error(fixture.metadataError);
  },
  readStatus: async (n: number) => { fixture.queries.push(`status:${n}`); return null; },
  issueMeta: async (n: number) => ({ number: n, author: "owner", assignees: ["another-worker"], labels: ["blocked"], updatedAt: clock - 13 * 3_600_000, isPR: false }),
  lastPRActivity: async () => 0,
  listFreeIssues: async () => fixture.queued, isAuthorized: async () => ({ ok: true, why: "fixture owner" }),
  defaultBranch: async () => "main", claim: action("claim"), closeVerified: action("verified"),
  failedChecksLog: async () => "fixture failure", markFailed: action("failed"),
  ciLabels: () => ["full-ci"],
  findOpenPR: async () => "https://example.test/pr/1",
  addPRLabels: async () => { fixture.actions.push("verify-ci-labels"); return { added: false }; },
  release: async (i: any) => { fixture.actions.push(`release-claim:${i.number}`); },
} });
mock.module("../src/git.ts", { namedExports: {
  ensureClone: async () => {}, createWorkspace: async (n: number) => ({ dir: directory, branch: `nona/issue-${n}`, base: "main" }),
  removeWorkspace: async () => {}, commitsAhead: async () => 0, changedFiles: async () => [], diffStat: async () => "",
  push: async () => { fixture.actions.push("push"); }, pushProgress: async () => {}, commitAll: async () => {},
  stageResolvedConflicts: async () => { fixture.actions.push("stage-resolved-conflicts"); },
  hasConflicts: async () => fixture.prs.some((pr) => pr.mergeable === "CONFLICTING") && !fixture.actions.includes("stage-resolved-conflicts"),
  mergeBaseInto: async () => { fixture.beforeMergeBase?.(); return !fixture.prs.some((pr) => pr.mergeable === "CONFLICTING"); }, remoteTagExists: async () => fixture.tags.includes("v0.34.0"),
  tagAndPush: async (tag: string) => { fixture.actions.push(`tag:${tag}`); fixture.tags.push(tag); }, baseHead: async () => sha,
} });
mock.module("../src/log.ts", { namedExports: {
  forIssue: () => ilog, log: (_level: string, _scope: string, s: string) => logMessages.push(s),
  setPhase: () => {}, activity: new Map(), fmtDuration: () => "0s", logDir: directory,
} });
mock.module("../src/agent.ts", { namedExports: {
  NETWORK_TEXT: /network error/, runAgent: async (options: any) => { fixture.actions.push(`agent:${options.issue}`); fixture.afterAgent?.(); return { ok: true, text: "fixed" }; },
} });
mock.module("../src/pipeline.ts", { namedExports: {
  StopError: class extends Error {}, runPipeline: async () => ({ noChangesNeeded: true, body: "fixture" }),
} });
const releases = await import("../src/release.js");
const { config } = await import("../src/config.js");

beforeEach(() => {
  clock += 60_000;
  fixture = {
    tags: ["v0.33.0", "v0.34.0"],
    milestones: [milestone(33, "v0.33.0", "closed"), milestone(34, "v0.34.0"), milestone(35, "v0.35.0")],
    members: { "v0.33.0": [member(330)], "v0.34.0": [member(341, "Release v0.34.0")], "v0.35.0": [member(351, "Later task", "OPEN")] },
    tagSha: sha, release: published(), runs: [successfulRun()], prs: [], queued: [], actions: [], queries: [],
  };
  config.autoMerge = false;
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

test("current CI repair works with auto-merge off and future PRs are preserved", async () => {
  fixture.release = null;
  fixture.prs = [pr(341), pr(351), pr(342, "success")];
  const jobs = await releases.maintainPRs(() => false, ctx);
  assert.deepEqual(jobs.map((j) => [j.issue, j.kind]), [[341, "ci-fix"]]);
  assert.deepEqual(fixture.actions, []);
});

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
    fixture.afterAgent = () => { fixture.issueMetadata = { 341: metadata }; };
    const jobs = await releases.maintainPRs(() => false, ctx);
    assert.equal(jobs.length, 1);
    await jobs[0].run();
    assert.deepEqual(fixture.actions, ["agent:341", "stage-resolved-conflicts"]);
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
  fixture.beforeMergeBase = () => { fixture.issueMetadata = { 341: { labels: [{ name: "blocked" }] } }; };
  const jobs = await releases.maintainPRs(() => false, ctx);
  await assert.rejects(jobs[0].run(), /authorization changed before the agent/);
  assert.deepEqual(fixture.actions, []);
});
test("a milestone moved to a future release during the agent prevents its push", async () => {
  fixture.release = null;
  fixture.prs = [{ ...pr(345), mergeable: "CONFLICTING" }];
  fixture.afterAgent = () => { fixture.issueVersions = { 345: "v0.35.0" }; };
  const jobs = await releases.maintainPRs(() => false, ctx);
  await jobs[0].run();
  assert.deepEqual(fixture.actions, ["agent:345", "stage-resolved-conflicts"]);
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
  config.workAhead = 2; // even a runtime mutation cannot bypass the dispatch comparison
  logMessages.length = 0;
  process.argv.push("--once");
  await import("../src/main.js");
  for (let attempt = 0; attempt < 100 && !logMessages.some((s) => s.startsWith("bye")); attempt++) await pause(10);
  assert.ok(logMessages.some((s) => s.startsWith("bye")), "one-poll harness must finish");
  assert.ok(fixture.actions.includes("agent:341"), "current failed CI must receive a repair job");
  assert.ok(!fixture.actions.includes("claim:351"), "later issue must stay untouched");
  assert.ok(!fixture.actions.includes("claim:342"), "a created but unverified release issue must not reach a worker");
  assert.ok(logMessages.some(message => /release issue metadata could not be verified/.test(message)));
  assert.ok(fixture.actions.includes("release-claim:340"), "abandoned current harness work should be recoverable");
  assert.ok(!fixture.actions.includes("release-claim:404"), "future claims must not be reset");
  assert.ok(!fixture.queries.includes("status:404"), "filter future work before recovery examines or mutates its claim");
  assert.ok(!fixture.actions.some((s) => s.startsWith("merge:")), "CI repair must not grant merge permission");
});

test.after(() => { now.mock.restore(); rmSync(directory, { recursive: true, force: true }); });
