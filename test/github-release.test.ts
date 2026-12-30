import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/github-fixture";
process.env.NONA_WORK_AHEAD = "0";
process.env.NONA_CLAIM_LABEL = "blocked";
process.env.NONA_BASE_BRANCH = "";
let responses: (unknown | Error)[];
let requests: string[][];
let rejectGraphQLLabelEdit: boolean;
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    assert.equal(command, "gh");
    requests.push(args);
    if (args[0] === "api" && args.at(-1)?.includes(".allow_squash_merge"))
      return JSON.stringify({ squash: true });
    if (rejectGraphQLLabelEdit && args[0] === "pr" && args[1] === "edit")
      throw new Error("GraphQL: Resource not accessible; token requires read:org");
    assert.ok(responses.length, `unexpected request ${args.join(" ")}`);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === "string" ? next : JSON.stringify(next);
  },
} });
const github = await import("../src/github.js");
beforeEach(() => { responses = []; requests = []; rejectGraphQLLabelEdit = false; });

test("milestone selection reads every page, including a release beyond the first 100", async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `v0.${i}.0` }));
  const last = { number: 101, title: "v0.100.0" };
  responses = [[first, [last]]];
  assert.deepEqual(await github.listMilestones("all"), [...first, last]);
  assert.ok(requests[0].includes("--paginate"));
});

const candidate = { number: 12, url: "https://github.com/40oleg/github-fixture/pull/12", headRefName: "nona/issue-9",
  headRefOid: "a".repeat(40), isDraft: false, mergeable: "MERGEABLE" as const, mergeStateStatus: "CLEAN",
  createdAt: "2026-11-17T00:00:00Z", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] };
const failingPR = { ...candidate, statusCheckRollup: [
  { status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/40oleg/github-fixture/actions/runs/99/job/101" },
  { status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/40oleg/github-fixture/actions/runs/99/job/102" },
] };
const firstRun = { id: 99, head_sha: candidate.headRefOid, run_attempt: 1, status: "completed",
  workflow_id: 5, run_number: 12, event: "pull_request", head_branch: candidate.headRefName, conclusion: "failure" };
const inventory = (...runs: typeof firstRun[]) => [{ total_count: runs.length, workflow_runs: runs }];
const newer = { ...firstRun, id: 100, run_number: 13, status: "queued", conclusion: "" };
const firstJobs = [{ total_count: 2, jobs: [
  { id: 101, run_id: 99, status: "completed", conclusion: "failure" },
  { id: 102, run_id: 99, status: "completed", conclusion: "success" },
] }];
test("a newer label event blocks stale retries during planning and after claim verification", async () => {
  responses = [firstRun, firstJobs, inventory(newer, firstRun)];
  assert.deepEqual(await github.failedJobRetryPlan(failingPR), []);
  responses = [firstRun, firstJobs, inventory(firstRun), inventory(newer, firstRun)];
  assert.equal(await github.rerunFailedJobs(failingPR, async () => {}), 0);
  assert.ok(!requests.some(args => args.includes("POST")));
});
test("cancelled workflows are rechecked after ownership verification", async () => {
  const cancelled = { ...firstRun, conclusion: "cancelled" };
  const list = [{ databaseId: 99, workflowName: "CI", attempt: 1, conclusion: "cancelled" }];
  responses = [list, inventory(cancelled, newer)];
  assert.equal(await github.rerunCancelled(candidate.headRefOid), 0);
  responses = [list, inventory(cancelled), ""];
  assert.equal(await github.rerunCancelled(candidate.headRefOid), 1);
});
test("truncated run inventory cannot authorize replay", async () => {
  responses = [firstRun, firstJobs, [{ total_count: 2, workflow_runs: [firstRun] }]];
  await assert.rejects(github.failedJobRetryPlan(failingPR), /Incomplete workflow/);
});
test("a single failed job is retried by exact id without restarting successful jobs", async () => {
  responses = [firstRun, firstJobs, inventory(firstRun), inventory(firstRun, { ...newer, workflow_id: 6 }), ""];
  let guards = 0;
  assert.equal(await github.rerunFailedJobs(failingPR, async () => { guards++; }), 1);
  assert.equal(guards, 1);
  assert.deepEqual(requests.at(-1), ["api", "-X", "POST", "repos/40oleg/github-fixture/actions/jobs/101/rerun"]);
});
test("a second attempt or live run is not restarted", async () => {
  for (const run of [{ ...firstRun, run_attempt: 2 }, { ...firstRun, status: "in_progress" },
    { ...firstRun, head_sha: "b".repeat(40) }]) {
    responses = [run];
    assert.deepEqual(await github.failedJobRetryPlan(failingPR), []);
  }
});
test("an incomplete job inventory cannot dispatch a retry", async () => {
  responses = [firstRun, [{ ...firstJobs[0], total_count: 3 }]];
  await assert.rejects(github.rerunFailedJobs(failingPR, async () => {}), /Incomplete/);
  assert.ok(!requests.some(args => args.includes("POST")));
});
test("an independently restarted run cannot be dispatched again", async () => {
  responses = [firstRun, firstJobs, inventory(firstRun), inventory({ ...firstRun, run_attempt: 2 })];
  assert.equal(await github.rerunFailedJobs(failingPR, async () => {}), 0);
  assert.ok(!requests.some(args => args.includes("POST")));
});
const livePR = { ...candidate, state: "OPEN", baseRefName: "main", isCrossRepository: false,
  headRepository: { nameWithOwner: "40oleg/github-fixture" } };
test("automatic maintenance selects only issue branches in this repository targeting its configured base", async () => {
  responses = [[livePR, { ...livePR, number: 13, headRefName: "issue-9-fix" },
    { ...livePR, number: 14, baseRefName: "nona/issue-2" }, { ...livePR, number: 15, isCrossRepository: true }]];
  assert.deepEqual((await github.listHarnessPRs("main")).map(pr => pr.number), [12]);
  const baseOption = requests[0].indexOf("--base");
  assert.ok(baseOption > 0);
  assert.equal(requests[0][baseOption + 1], "main");
});
for (const [name, change] of Object.entries({
  stacked: { baseRefName: "nona/issue-8" }, fork: { isCrossRepository: true },
  wrongRepo: { headRepository: { nameWithOwner: "other/fork" } }, draft: { isDraft: true },
  moved: { headRefOid: "b".repeat(40) }, failed: { statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }] },
})) {
  test(`merge refuses a ${name} PR after the initial green poll`, async () => {
    responses = [[], { ...livePR, ...change }];
    await assert.rejects(github.mergePR(candidate, "main"));
    assert.ok(!requests.some(args => args[0] === "pr" && args[1] === "merge"));
  });
}

test("merging a parent waits for open dependent PRs including drafts", async () => {
  responses = [[{ number: 14, draft: true }]];
  await assert.rejects(github.mergePR(candidate, "main"), /dependent|stack/i);
  assert.ok(!requests.some(args => args.includes("merge")));
});

test("a PR moved out of the current milestone is held even if the issue remains current", async () => {
  for (const milestone of [null, { title: "v0.41.0" }]) {
    responses = [[], { ...livePR, milestone }];
    await assert.rejects(github.mergePR(candidate, "main", undefined, "v0.40.0"), /milestone/);
    assert.ok(!requests.some(args => args[1] === "merge"));
  }
});
test("fresh green PR merges only at the checked head and preserves its branch", async () => {
  responses = [[], livePR, ""];
  await github.mergePR(candidate, "main");
  const merge = requests.at(-1)!;
  assert.ok(merge.includes("--match-head-commit") && merge.includes(candidate.headRefOid));
  assert.ok(!merge.includes("--delete-branch"));
});

test("an explicit coordinator merge still verifies a named branch against the default base", async () => {
  const manual = { ...candidate, headRefName: "issue-9-fix" };
  responses = ["main", [], { ...livePR, ...manual }, ""];
  await github.mergePR(manual);
  assert.ok(requests.some(args => args.includes("defaultBranchRef")));
  assert.ok(requests.at(-1)!.includes(candidate.headRefOid));
});

test("BEHIND API requires a validated expected head and sends the protected REST PUT once", async () => {
  const head = "a".repeat(40);
  responses = [{ message: "Updating pull request branch.", url: "https://example.test/pr/8" }];
  assert.equal(await github.updateBranch(8, head), undefined, "202 supplies no resulting SHA");
  assert.deepEqual(requests, [["api", "-X", "PUT", "repos/40oleg/github-fixture/pulls/8/update-branch", "-f", `expected_head_sha=${head}`]]);
});

test("BEHIND API rejects missing/malformed expected heads without any request", async () => {
  for (const head of [undefined, "", "abc", "z".repeat(40)])
    await assert.rejects((github.updateBranch as any)(8, head), /expected head/i);
  assert.deepEqual(requests, []);
});

test("BEHIND API expected-head 422 and transport failure never retry", async () => {
  for (const error of [new Error("HTTP 422 expected_head_sha mismatch"), new Error("transport timeout")]) {
    requests = []; responses = [error];
    await assert.rejects(github.updateBranch(8, "a".repeat(40)), error);
    assert.equal(requests.length, 1);
  }
});

test("new release issues are repaired and verified before creation reports success", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8",
    { number: 8, labels: [{ name: "nona-agent" }, { name: "keep-owner-label" }], milestone: null },
    [], [[{ number: 35, title: "v0.35.0", state: "open", open_issues: 1, closed_issues: 0 }]], {},
    { number: 8, labels: ["nona-agent", "documentation", "complex", "keep-owner-label"].map(name => ({ name })), milestone: { title: "v0.35.0" } }];
  assert.equal(await github.createIssue("Release v0.35.0", "release", ["nona-agent", "documentation", "complex"], "v0.35.0"), 8);
  assert.deepEqual(requests.map(args => args[0]), ["issue", "api", "api", "api", "api", "api"]);
  assert.ok(requests[2].includes("labels[]=documentation"));
  assert.ok(!requests[2].includes("labels[]=keep-owner-label"));
  assert.ok(requests[4].includes("milestone=35"));
  assert.ok(requests[0].includes("documentation"));
  assert.ok(requests[0].includes("complex"));
});

test("release issue metadata still missing after repair cannot report success", async () => {
  const metadata = { number: 8, labels: [], milestone: { title: "v0.35.0" } };
  responses = ["https://github.com/40oleg/github-fixture/issues/8", metadata, [], metadata];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"], "v0.35.0"), /missing required labels/);
});

test("a correctly created issue needs read-back but no metadata mutation", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8",
    { number: 8, labels: [{ name: "documentation" }], milestone: { title: "v0.35.0" } }];
  assert.equal(await github.createIssue("Release", "release", ["documentation"], "v0.35.0"), 8);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => !request.includes("POST") && !request.includes("PATCH")));
});
test("missing milestone after REST repair cannot report successful issue creation", async () => {
  const metadata = { number: 8, labels: [{ name: "documentation" }], milestone: null };
  responses = ["https://github.com/40oleg/github-fixture/issues/8", metadata,
    [[{ number: 35, title: "v0.35.0" }]], {}, metadata];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"], "v0.35.0"), /missing required milestone/);
});
test("unavailable required milestone prevents a successful issue creation report", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8",
    { number: 8, labels: [{ name: "documentation" }], milestone: null }, [[]]];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"], "v0.35.0"), /milestone.*unavailable/);
  assert.ok(!requests.some(request => request.includes("PATCH")));
});
test("unavailable issue read-back propagates instead of reporting creation success", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8", ...Array(3).fill(new Error("HTTP 503"))];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"]), /503/);
});
test("malformed issue label evidence fails closed before repair", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8", { number: 8, labels: {} }];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"]), /Invalid created issue metadata/);
  assert.equal(requests.length, 2);
});
test("contradictory required issue types are rejected before creating an issue", async () => {
  await assert.rejects(github.createIssue("Release", "release", ["documentation", "bug"]), /contradictory required types/);
  assert.deepEqual(requests, []);
});
test("an unexpected issue type fails closed without removing unrelated labels", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8",
    { number: 8, labels: ["documentation", "bug", "keep-owner-label"].map(name => ({ name })), milestone: { title: "v0.35.0" } }];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"], "v0.35.0"), /contradictory type labels/);
  assert.equal(requests.length, 2);
});
test("a contradictory type introduced during metadata repair prevents a success report", async () => {
  responses = ["https://github.com/40oleg/github-fixture/issues/8", { number: 8, labels: [], milestone: { title: "v0.35.0" } }, [],
    { number: 8, labels: ["documentation", "enhancement"].map(name => ({ name })), milestone: { title: "v0.35.0" } }];
  await assert.rejects(github.createIssue("Release", "release", ["documentation"], "v0.35.0"), /contradictory type labels/);
});
test("a manually created release issue is repaired without creating another issue", async () => {
  responses = [{ number: 8, labels: [{ name: "nona-agent" }], milestone: { title: "v0.35.0" } }, [],
    { number: 8, labels: ["nona-agent", "documentation", "complex"].map(name => ({ name })), milestone: { title: "v0.35.0" } }];
  await github.ensureIssueMetadata(8, ["nona-agent", "documentation", "complex"], "v0.35.0");
  assert.ok(requests.every(request => request[0] === "api"));
  assert.ok(requests[1].includes("POST"));
});

const dispatchMetadata = () => ({ number: 8, state: "open", assignees: [],
  labels: ["nona-agent", "documentation"].map(name => ({ name })), milestone: { title: "v0.35.0" } });
for (const [name, change] of [
  ["future milestone", (issue: any) => { issue.milestone.title = "v0.36.0"; }],
  ["removed milestone", (issue: any) => { issue.milestone = null; }],
  ["removed queue authorization", (issue: any) => { issue.labels = [{ name: "documentation" }]; }],
  ["closed issue", (issue: any) => { issue.state = "closed"; }],
  ["assigned worker", (issue: any) => { issue.assignees = [{ login: "another-worker" }]; }],
  ["blocked claim", (issue: any) => { issue.labels.push({ name: "blocked" }); }],
  ["harness wip claim", (issue: any) => { issue.labels.push({ name: "nona-agent:wip" }); }],
] as const) {
  test(`fresh ${name} prevents release dispatch before any metadata repair`, async () => {
    const metadata = dispatchMetadata();
    change(metadata);
    responses = [metadata];
    await assert.rejects(github.ensureIssueMetadata(8, ["nona-agent", "documentation", "complex"], "v0.35.0", "dispatch"));
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], ["api", "repos/40oleg/github-fixture/issues/8"]);
  });
}
test("creation verification cannot overwrite a non-null owner-changed milestone", async () => {
  const metadata = dispatchMetadata();
  metadata.milestone.title = "v0.36.0";
  responses = ["https://github.com/40oleg/github-fixture/issues/8", metadata];
  await assert.rejects(github.createIssue("Release", "release", ["nona-agent", "documentation"], "v0.35.0"), /milestone.*changed/i);
  assert.equal(requests.length, 2);
});

test("release dispatch can repair missing type/topic metadata while queue authorization stays valid", async () => {
  const metadata = dispatchMetadata();
  responses = [metadata, [], { ...metadata, labels: [...metadata.labels, { name: "complex" }] }];
  await github.ensureIssueMetadata(8, ["nona-agent", "documentation", "complex"], "v0.35.0", "dispatch");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1], ["api", "-X", "POST", "repos/40oleg/github-fixture/issues/8/labels", "-f", "labels[]=complex"]);
});

for (const [name, change] of [
  ["future milestone", (issue: any) => { issue.milestone.title = "v0.36.0"; }],
  ["removed milestone", (issue: any) => { issue.milestone = null; }],
  ["removed queue authorization", (issue: any) => { issue.labels = issue.labels.filter((label: any) => label.name !== "nona-agent"); }],
  ["closed issue", (issue: any) => { issue.state = "closed"; }],
  ["assigned worker", (issue: any) => { issue.assignees = [{ login: "another-worker" }]; }],
  ["blocked claim", (issue: any) => { issue.labels.push({ name: "blocked" }); }],
  ["harness wip claim", (issue: any) => { issue.labels.push({ name: "nona-agent:wip" }); }],
] as const) {
  test(`${name} after metadata repair still prevents dispatch without further mutation`, async () => {
    const after = dispatchMetadata();
    after.labels.push({ name: "complex" });
    change(after);
    responses = [dispatchMetadata(), [], after];
    await assert.rejects(github.ensureIssueMetadata(8, ["nona-agent", "documentation", "complex"], "v0.35.0", "dispatch"));
    assert.equal(requests.length, 3);
    assert.equal(requests[2][1], "repos/40oleg/github-fixture/issues/8");
    assert.ok(!requests.some(request => request.includes("PATCH")));
  });
}

test("REST label updates work when GraphQL PR editing requires unavailable read:org scope", async () => {
  rejectGraphQLLabelEdit = true;
  const headSha = "a".repeat(40);
  responses = [{ labels: [] }, [], { labels: [{ name: "full-ci" }], headRefOid: headSha }];
  assert.deepEqual(await github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), { added: true, headSha });
  assert.deepEqual(requests[1], ["api", "-X", "POST", "repos/40oleg/github-fixture/issues/1/labels", "-f", "labels[]=full-ci"]);
});

test("a failed CI label update prevents publication instead of being swallowed", async () => {
  responses = [{ labels: [] }, new Error("label update forbidden")];
  await assert.rejects(github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), /forbidden/);
});

test("a successful label edit must be followed by verified labels", async () => {
  responses = [{ labels: [] }, "", { labels: [{ name: "bug" }] }];
  await assert.rejects(github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), /missing.*full-ci/i);
});

test("verified CI label updates preserve unrelated labels", async () => {
  responses = [{ labels: [{ name: "bug" }] }, "", { labels: [{ name: "bug" }, { name: "full-ci" }, { name: "custom-owner-label" }], headRefOid: "a".repeat(40) }];
  await github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]);
  assert.equal(requests[1][0], "api");
  assert.ok(requests[1].includes("labels[]=full-ci"));
  assert.ok(!requests[1].includes("labels[]=bug"));
  assert.equal(requests[0][1], "view");
  assert.equal(requests[2][1], "view");
});

test("label read-back reports a repaired label and its verified remote head", async () => {
  const headSha = "a".repeat(40);
  responses = [{ labels: [{ name: "bug" }] }, "", { labels: [{ name: "bug" }, { name: "full-ci" }], headRefOid: headSha }];
  assert.deepEqual(await github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), { added: true, headSha });
});
test("existing labels do not report a repair that would trigger redundant CI", async () => {
  const metadata = { labels: [{ name: "full-ci" }], headRefOid: "a".repeat(40) };
  rejectGraphQLLabelEdit = true;
  responses = [metadata, metadata];
  assert.deepEqual(await github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), { added: false, headSha: metadata.headRefOid });
  assert.equal(requests.length, 2);
  assert.ok(requests.every((request) => request[0] === "pr" && request[1] === "view"));
});
test("a repaired label without verified remote head metadata blocks publication", async () => {
  responses = [{ labels: [] }, "", { labels: [{ name: "full-ci" }] }];
  await assert.rejects(github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), /Invalid PR head SHA/);
});
for (const headRefOid of [undefined, null, "", "not-a-commit", "a".repeat(39)]) {
  test(`already-present CI labels require a valid remote head: ${JSON.stringify(headRefOid)}`, async () => {
    const metadata = { labels: [{ name: "full-ci" }], headRefOid };
    responses = [metadata, metadata];
    await assert.rejects(github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", ["full-ci"]), /Invalid PR head SHA/);
  });
}
test("no required CI labels means no metadata mutation or refresh", async () => {
  assert.deepEqual(await github.addPRLabels("https://github.com/40oleg/github-fixture/pull/1", []), { added: false });
  assert.deepEqual(requests, []);
});

for (const url of [
  "https://github.com/other/repo/pull/1", "http://github.com/40oleg/github-fixture/pull/1",
  "https://github.com/40oleg/github-fixture/issues/1", "https://github.com/40oleg/github-fixture/pull/0",
  "https://github.com/40oleg/github-fixture/pull/99999999999999999", "https://github.com/40oleg/github-fixture/pull/1?other=2",
]) {
  test(`label updates reject a mismatched or ambiguous PR URL: ${url}`, async () => {
    await assert.rejects(github.addPRLabels(url, ["full-ci"]), /Invalid PR URL/);
    assert.deepEqual(requests, []);
  });
}

const publicationIssue = { number: 1, title: "fix", body: "", url: "https://example.test/issue/1",
  labels: [{ name: "bug" }, { name: "complex" }], milestone: { number: 35, title: "v0.35.0" } };
const publicationURL = "https://github.com/40oleg/github-fixture/pull/1";
const createdPR = { url: publicationURL, state: "OPEN", headRepository: { name: "github-fixture", nameWithOwner: "40oleg/github-fixture" },
  headRefName: "nona/issue-1", baseRefName: "main", isCrossRepository: false,
  isDraft: true, headRefOid: "a".repeat(40), body: "Closes #1\n\nfix",
  labels: ["bug", "complex", "full-ci"].map(name => ({name})), milestone: publicationIssue.milestone };
test("new PR publication reads back every inherited label, CI label and planned milestone", async () => {
  responses = [publicationURL, { ...createdPR, labels: [] }, {}, createdPR, createdPR, "", { ...createdPR, isDraft: false }];
  assert.equal(await github.openPR(publicationIssue, "nona/issue-1", "main", "fix", false, ["full-ci"]), publicationURL);
  assert.ok(requests[0].includes("--draft"));
  assert.ok(requests[2].includes("POST") && requests[2].includes("labels[]=complex"));
  assert.equal(requests.at(-2)?.[1], "ready");
});
test("a newly created PR with missing milestone evidence fails publication", async () => {
  const missing = { ...createdPR, milestone: null };
  responses = [publicationURL, missing, {}, missing];
  await assert.rejects(github.openPR(publicationIssue, "nona/issue-1", "main", "fix", false, ["full-ci"]), /metadata/);
  assert.ok(requests[2].includes("milestone=35"));
  assert.ok(!requests.some(args => args[1] === "ready"));
});

test("annotated release tags are peeled to the exact commit", async () => {
  responses = [
    { object: { type: "tag", sha: "a".repeat(40) } },
    { object: { type: "tag", sha: "b".repeat(40) } },
    { object: { type: "commit", sha: "c".repeat(40) } },
  ];
  assert.equal(await github.tagCommit("v0.34.0"), "c".repeat(40));
  assert.deepEqual(requests.map((r) => r[1]), [
    "repos/40oleg/github-fixture/git/ref/tags/v0.34.0",
    `repos/40oleg/github-fixture/git/tags/${"a".repeat(40)}`,
    `repos/40oleg/github-fixture/git/tags/${"b".repeat(40)}`,
  ]);
});

const releaseMilestone = { number: 35, title: "v0.35.0", state: "open", open_issues: 0, closed_issues: 1 };
const closedAt = "2026-11-17T12:00:00Z";
const closedRelease = { number: 8, state: "closed", state_reason: "completed", closed_at: closedAt,
  milestone: releaseMilestone, labels: [{ name: "nona-agent:done" }] };
const receipt = { state: "done", phase: "verified — no changes needed", repo: "40oleg/github-fixture",
  issue: 8, milestone: 35, version: "v0.35.0", base: "main", closedAt, nonce: "owned-attempt", verifiedHead: "c".repeat(40) };
const statusComment = (data: object, author = "owner") => JSON.stringify({
  author, body: `Verification report\n\n<!-- nona-status ${JSON.stringify(data)} -->`,
});
test("only the authenticated last no-change receipt for this closure authorizes its pinned SHA", async () => {
  responses = [closedRelease, "owner", statusComment(receipt)];
  assert.equal(await github.verifiedReleaseHead(8, releaseMilestone, "main"), receipt.verifiedHead);
  for (const newer of [statusComment(receipt, "someone"), statusComment({ ...receipt, base: "old" }),
    statusComment({ ...receipt, milestone: 36 }), statusComment({ ...receipt, state: "working" }),
    statusComment({ ...receipt, closedAt: "2026-11-16T12:00:00Z" }), statusComment({ ...receipt, verifiedHead: "main" })]) {
    responses = [closedRelease, "owner", statusComment(receipt) + "\n" + newer];
    assert.equal(await github.verifiedReleaseHead(8, releaseMilestone, "main"), null);
  }
  responses = [{ ...closedRelease, labels: [...closedRelease.labels, { name: "blocked" }] }];
  assert.equal(await github.verifiedReleaseHead(8, releaseMilestone, "main"), null);
});
test("only a closing PR from the expected repository merged into the release base supplies its commit", async () => {
  const ref = { number: 1, repository: { owner: { login: "40oleg" }, name: "github-fixture" } };
  responses = [[{ ...ref, repository: { owner: { login: "other" }, name: "fork" } }, ref, { ...ref, number: 2 }],
    { state: "MERGED", baseRefName: "stack-parent", mergeCommit: { oid: "f".repeat(40) } },
    { state: "MERGED", baseRefName: "main", mergeCommit: { oid: receipt.verifiedHead } }];
  assert.equal(await github.closingMergeCommit(8, "main"), receipt.verifiedHead);
  assert.equal(requests.length, 3);
});
test("missing release is incomplete while unavailable release metadata propagates", async () => {
  responses = [new Error("gh api failed: Not Found (HTTP 404)")];
  assert.equal(await github.releaseForTag("v0.34.0"), null);
  responses = Array(3).fill(new Error("gh api failed: unavailable (HTTP 503)"));
  await assert.rejects(github.releaseForTag("v0.34.0"), /503/);
});
const successfulWorkflowRun = { id: 10, run_attempt: 1, run_started_at: "2026-10-31T01:00:00Z", head_sha: "a".repeat(40), head_branch: "v0.34.0", event: "push", status: "completed", conclusion: "success" };

test("release workflow query is bounded and scoped to configured workflow, push event and commit", async () => {
  responses = [{ total_count: 1, workflow_runs: [successfulWorkflowRun] }];
  assert.equal((await github.releaseWorkflowRuns("a".repeat(40)))[0].id, 10);
  assert.equal(requests[0][1], `repos/40oleg/github-fixture/actions/workflows/release.yml/runs?head_sha=${"a".repeat(40)}&event=push&per_page=100`);
});
test("complete empty workflow evidence is returned without another API request", async () => {
  responses = [{ total_count: 0, workflow_runs: [] }];
  assert.deepEqual(await github.releaseWorkflowRuns("a".repeat(40)), []);
  assert.equal(requests.length, 1);
});

test("empty release evidence gets one tag-scoped read with the same SHA and push filter", async () => {
  const run = successfulWorkflowRun;
  responses = [{ total_count: 0, workflow_runs: [] }, { total_count: 1, workflow_runs: [run] }];
  assert.deepEqual(await github.releaseWorkflowRuns(run.head_sha, run.head_branch), [run]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1][1], requests[0][1] + "&branch=v0.34.0");
});
test("empty release evidence stays empty after two reads and incomplete retry metadata fails closed", async () => {
  const empty = { total_count: 0, workflow_runs: [] };
  responses = [empty, empty, empty, { total_count: 1, workflow_runs: [] }];
  assert.deepEqual(await github.releaseWorkflowRuns(successfulWorkflowRun.head_sha, "v0.34.0"), []);
  await assert.rejects(github.releaseWorkflowRuns(successfulWorkflowRun.head_sha, "v0.34.0"), /Incomplete/);
  assert.equal(requests.length, 4);
});
test("nonempty release evidence including a failed attempt is never replaced", async () => {
  const failed = { ...successfulWorkflowRun, conclusion: "failure" };
  responses = [{ total_count: 1, workflow_runs: [failed] }];
  assert.deepEqual(await github.releaseWorkflowRuns(failed.head_sha, failed.head_branch), [failed]);
  assert.equal(requests.length, 1);
});

test("a complete workflow page at the 100-run bound is accepted", async () => {
  responses = [{ total_count: 100, workflow_runs: Array.from({ length: 100 }, (_, i) => ({ ...successfulWorkflowRun, id: i + 1 })) }];
  assert.equal((await github.releaseWorkflowRuns("a".repeat(40))).length, 100);
  assert.equal(requests.length, 1);
});

for (const [name, count, length] of [
  ["partial page", 2, 1],
  ["underreported count", 0, 1],
  ["truncated over-limit result", 101, 100],
  ["complete over-limit result", 101, 101],
] as const) {
  test(`${name} cannot expose an earlier successful run as complete workflow evidence`, async () => {
    responses = [{ total_count: count, workflow_runs: Array.from({ length }, (_, i) => ({ ...successfulWorkflowRun, id: i + 1 })) }];
    await assert.rejects(github.releaseWorkflowRuns("a".repeat(40)), /workflow/i);
    assert.equal(requests.length, 1);
  });
}

for (const [name, count] of [
  ["missing", undefined],
  ["null", null],
  ["negative", -1],
  ["fractional", 1.5],
  ["string", "1"],
  ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
] as const) {
  test(`${name} workflow total count is unavailable release evidence`, async () => {
    responses = [{ total_count: count, workflow_runs: [successfulWorkflowRun] }];
    await assert.rejects(github.releaseWorkflowRuns("a".repeat(40)), /workflow/i);
    assert.equal(requests.length, 1);
  });
}

test("malformed tag or workflow metadata cannot become successful release evidence", async () => {
  responses = [{ object: { type: "commit", sha: "not-a-sha" } }];
  await assert.rejects(github.tagCommit("v0.34.0"), /tag|commit|SHA/i);
  responses = [{ total_count: 0, workflow_runs: null }];
  await assert.rejects(github.releaseWorkflowRuns("a".repeat(40)), /workflow/i);
});

test("missing requested milestone is unavailable evidence rather than an empty issue list", async () => {
  responses = [[[]]];
  await assert.rejects(github.issuesInMilestone("v0.34.0"), /milestone.*v0\.34\.0/i);
});
test("a milestone from the release inventory fetches its members by number without relisting all versions", async () => {
  const milestone = { number: 28, title: "v0.34.0", state: "closed", open_issues: 0, closed_issues: 0 };
  responses = [""];
  assert.deepEqual(await github.issuesInMilestone(milestone), []);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].some(arg => arg.includes("/issues?milestone=28&")));
});
for (const [name, counts] of [
  ["populated", { open_issues: 1, closed_issues: 0 }],
  ["unknown", { open_issues: undefined, closed_issues: 0 }],
] as const) {
  test(`empty issue response cannot prove a milestone with ${name} counters empty`, async () => {
    responses = [[[{ number: 28, title: "v0.34.0", state: "open", ...counts }]], ""];
    await assert.rejects(github.issuesInMilestone("v0.34.0"), /milestone.*v0\.34\.0/i);
  });
}
test("explicit zero milestone counters permit a genuinely empty issue response", async () => {
  responses = [[[{ number: 28, title: "v0.34.0", state: "open", open_issues: 0, closed_issues: 0 }]], ""];
  assert.deepEqual(await github.issuesInMilestone("v0.34.0"), []);
});
test("completion membership query explicitly proves empty using bounded REST data that includes PRs", async () => {
  responses = [[]];
  assert.equal(await github.milestoneHasNoOpenMembers(28), true);
  assert.deepEqual(requests, [["api", "repos/40oleg/github-fixture/issues?milestone=28&state=open&per_page=5"]]);
});
test("an open PR prevents the completion membership query from proving empty", async () => {
  responses = [[{ number: 611, state: "open", pull_request: { url: "https://api.github.com/repos/40oleg/github-fixture/pulls/611" } }]];
  assert.equal(await github.milestoneHasNoOpenMembers(28), false);
});
for (const response of [null, { items: [] }, "not-json"]) {
  test(`malformed open membership response ${JSON.stringify(response)} is unavailable evidence`, async () => {
    responses = [response];
    await assert.rejects(github.milestoneHasNoOpenMembers(28));
  });
}
test("unavailable open membership response propagates to the completion caller", async () => {
  responses = Array(3).fill(new Error("gh api unavailable (HTTP 503)"));
  await assert.rejects(github.milestoneHasNoOpenMembers(28), /503/);
});
test("Nona dashboard reads all pages for a manual branch without adopting it", async () => {
  const { config } = await import("../src/config.js");
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    const oid = "d".repeat(40);
    const manual = { ...livePR, headRefName: "issue-723-native-worker-pool", headRefOid: oid,
      headRepository: { nameWithOwner: config.repo }, statusCheckRollup: [success] };
    const nodes = Array.from({ length: 139 }, (_, i) => ({ ...success, __typename: "CheckRun",
      id: String(i), name: i === 0 ? success.name : "suite " + i,
      status: i < 96 ? "COMPLETED" : "QUEUED", conclusion: i < 96 ? "SUCCESS" : null }));
    const page = (start: number) => ({ data: { repository: { object: { oid,
      statusCheckRollup: { contexts: { totalCount: nodes.length, nodes: nodes.slice(start, start + 100),
        pageInfo: { hasNextPage: !start, endCursor: start ? null : "next" } } } } } } });
    responses = [[manual], page(0), page(100)];
    const observed: number[] = [];
    assert.deepEqual(await github.listHarnessPRs("main", p =>
      observed.push(p.statusCheckRollup.filter(github.isPending).length)), []);
    assert.deepEqual(observed, [43]);
    assert.ok(requests.at(-1)?.includes("cursor=next"));
    responses = [[manual], page(0), {}];
    assert.deepEqual(await github.listHarnessPRs("main", p => {
      assert.equal(p.incompleteChecks, true);
      assert.equal(github.checksSucceeded(p.statusCheckRollup), false);
    }), []);
    assert.equal(responses.length, 0);
  } finally { config.repo = repo; }
});

test("Nona rechecks the pinned base and integrated gate immediately before merge", async () => {
  const { config } = await import("../src/config.js");
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    const base = "b".repeat(40);
    const gate = { name: "Integrated " + base, workflowName: "PR validation", status: "COMPLETED", conclusion: "SUCCESS" };
    const pr = { ...livePR, headRepository: { nameWithOwner: config.repo }, baseRefOid: base, statusCheckRollup: [gate] };
    const inventory = (...checks: typeof gate[]) => ({ data: { repository: { object: {
      oid: pr.headRefOid, statusCheckRollup: { contexts: {
        totalCount: checks.length, pageInfo: { hasNextPage: false },
        nodes: checks.map((c, i) => ({ ...c, id: String(i), __typename: "CheckRun",
          checkSuite: { workflowRun: { workflow: { name: c.workflowName } } } })),
      } },
    } } } });
    responses = [[], pr, inventory(gate, { ...gate, name: "unlisted", conclusion: "FAILURE" })];
    await assert.rejects(github.mergePR(pr, "main"), /checks/);
    responses = [[], { ...pr, statusCheckRollup: [{ ...gate, name: "missing", conclusion: "FAILURE" }] }, inventory(gate)];
    await assert.rejects(github.mergePR(pr, "main"), /omitted/);
    assert.ok(!requests.some(args => args[1] === "merge"));
    for (const change of [{baseRefOid: "c".repeat(40)}, {statusCheckRollup: [{...gate, name: "quick"}]}]) {
      responses = [[], { ...pr, ...change }, inventory(...(change.statusCheckRollup ?? [gate]))];
      await assert.rejects(github.mergePR(pr, "main"), /integrated/);
      assert.ok(!requests.some(args => args[1] === "merge"));
    }
    responses = [[], pr, inventory(gate), { ref: "refs/heads/main", object: { type: "commit", sha: "c".repeat(40) } }];
    await assert.rejects(github.mergePR(pr, "main"), e => e instanceof github.StaleIntegrationError);
    assert.ok(!requests.some(args => args[1] === "merge"));
    for (const ref of [
      { ref: "refs/heads/main", object: { type: "commit", sha: "invalid" } },
      { ref: "refs/heads/main", object: { type: "commit", sha: "0".repeat(40) } },
      { ref: "refs/heads/main", object: { type: "commit" } },
      { ref: "refs/heads/other", object: { type: "commit", sha: base } },
      { ref: "refs/heads/main", object: { type: "tag", sha: base } }, {},
    ]) {
      responses = [[], pr, inventory(gate), ref];
      await assert.rejects(github.mergePR(pr, "main"), e =>
        e instanceof Error && /live base/i.test(e.message) && !(e instanceof github.StaleIntegrationError));
      assert.ok(!requests.some(args => args[1] === "merge"));
    }
    responses = [[], pr, inventory(gate), { ref: "refs/heads/main", object: { type: "commit", sha: base } }, ""];
    await github.mergePR(pr, "main");
    assert.equal(requests.at(-2)?.[1], "repos/nona-friends/nona/git/ref/heads/main");
    assert.ok(requests.at(-1)?.includes(pr.headRefOid));
    assert.deepEqual(requests.at(-1)?.slice(-4), [
      "--match-head-commit", pr.headRefOid, "--body", `See #${pr.number} for implementation and validation details.`,
    ]);
  } finally { config.repo = repo; }
});

const success = { workflowName: "PR validation", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-20T01:00:00Z" };
for (const conflict of [
  { status: "QUEUED", conclusion: null, startedAt: null },
  { conclusion: "FAILURE", startedAt: "invalid" },
  { conclusion: "FAILURE", startedAt: success.startedAt },
]) {
  test("ambiguous rerun cannot be hidden by array order: " + JSON.stringify(conflict), async () => {
    const red = { ...success, ...conflict };
    for (const statusCheckRollup of [[success, red], [red, success]]) {
      responses = [[], { ...livePR, statusCheckRollup }, ""];
      await assert.rejects(github.mergePR(candidate, "main"), /checks/i);
      assert.ok(!requests.some(args => args[1] === "merge"));
    }
  });
}
test("skipped metadata runs cannot erase an executed or queued check", () => {
  const skip = { ...success, conclusion: "SKIPPED", startedAt: "2026-10-20T02:00:00Z" };
  const previous = { ...skip, startedAt: success.startedAt };
  assert.deepEqual(github.latestChecks([previous, skip]), [skip]);
  for (const actual of [success, { ...success, conclusion: "FAILURE" },
    { ...success, status: "QUEUED", conclusion: null }]) {
    for (const input of [[actual, skip], [skip, actual]]) {
      const checks = github.latestChecks(input);
      assert.ok(checks.includes(actual));
      assert.equal(github.checksSucceeded([...checks, { ...success, name: "other" }]), actual === success);
    }
  }
});

test("a clearly later successful rerun still supersedes an old failure", () => {
  const red = { ...success, conclusion: "FAILURE", startedAt: "2026-10-20T00:59:00Z" };
  for (const checks of [[success, red], [red, success]]) assert.deepEqual(github.latestChecks(checks), [success]);
});

test("a saturated search cannot hide an older release behind a thousand future tasks", async () => {
  const backlog = Array.from({length: 1000}, (_, index) => ({number: index + 1, milestone: {title: "v0.35.0"}}));
  const current = {number: 1500, milestone: {title: "v0.34.0"}};
  responses = [backlog, [current, { ...backlog[1], milestone: current.milestone }]];
  const queue = await github.listFreeIssues("v0.34.0");
  assert.equal(queue.at(-1)?.number, 1500);
  assert.equal(queue.filter(i => i.number === 2).length, 1);
  assert.equal(queue[1].milestone?.title, "v0.34.0");
  assert.equal(requests.length, 2);
  const search = requests[1][requests[1].indexOf("--search") + 1];
  assert.match(search, /milestone:"v0\.34\.0"/);
  assert.ok(search.includes('-label:"blocked"') && search.includes("no:assignee"));
});

test("the ordinary short queue still uses one issue search", async () => {
  responses = [[{number: 3}, {number: 1}]];
  assert.deepEqual((await github.listFreeIssues("v0.34.0")).map(i => i.number), [1, 3]);
  assert.equal(requests.length, 1);
});

test("automatic queueing uses current issue metadata and rejects unavailable assignment facts", async () => {
  const live = { number: 81, state: "open", title: "Task", user: { login: "Owner" }, assignees: [],
    labels: [{ name: "nona-agent" }], milestone: { title: "v0.34.0" }, updated_at: "2026-10-01T00:00:00Z" };
  responses = [live, { ...live, assignees: undefined }, { ...live, number: 82 }, { ...live, labels: [null] }];
  const metadata = await github.issueMeta(81);
  assert.equal(metadata.state, "OPEN");
  assert.equal(metadata.milestone, "v0.34.0");
  assert.deepEqual(metadata.labels, ["nona-agent"]);
  for (let i = 0; i < 3; i++) await assert.rejects(github.issueMeta(81), /assignment metadata/);
});
