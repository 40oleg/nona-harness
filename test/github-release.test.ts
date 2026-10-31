import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/github-fixture";
process.env.NONA_WORK_AHEAD = "0";
let responses: (unknown | Error)[];
let requests: string[][];
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    assert.equal(command, "gh");
    requests.push(args);
    assert.ok(responses.length, `unexpected request ${args.join(" ")}`);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === "string" ? next : JSON.stringify(next);
  },
} });
const github = await import("../src/github.js");
beforeEach(() => { responses = []; requests = []; });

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
test("missing release is incomplete while unavailable release metadata propagates", async () => {
  responses = [new Error("gh api failed: Not Found (HTTP 404)")];
  assert.equal(await github.releaseForTag("v0.34.0"), null);
  responses = [new Error("gh api failed: unavailable (HTTP 503)")];
  await assert.rejects(github.releaseForTag("v0.34.0"), /503/);
});
test("release workflow query is bounded and scoped to configured workflow, push event and commit", async () => {
  responses = [{ workflow_runs: [{ id: 10, run_attempt: 1, run_started_at: "2026-10-31T01:00:00Z", head_sha: "a".repeat(40), head_branch: "v0.34.0", event: "push", status: "completed", conclusion: "success" }] }];
  assert.equal((await github.releaseWorkflowRuns("a".repeat(40)))[0].id, 10);
  assert.equal(requests[0][1], `repos/40oleg/github-fixture/actions/workflows/release.yml/runs?head_sha=${"a".repeat(40)}&event=push&per_page=100`);
});
test("malformed tag or workflow metadata cannot become successful release evidence", async () => {
  responses = [{ object: { type: "commit", sha: "not-a-sha" } }];
  await assert.rejects(github.tagCommit("v0.34.0"), /tag|commit|SHA/i);
  responses = [{ workflow_runs: null }];
  await assert.rejects(github.releaseWorkflowRuns("a".repeat(40)), /workflow/i);
});

test("missing requested milestone is unavailable evidence rather than an empty issue list", async () => {
  responses = [[], []];
  await assert.rejects(github.issuesInMilestone("v0.34.0"), /milestone.*v0\.34\.0/i);
});
for (const [name, counts] of [
  ["populated", { open_issues: 1, closed_issues: 0 }],
  ["unknown", { open_issues: undefined, closed_issues: 0 }],
] as const) {
  test(`empty issue response cannot prove a milestone with ${name} counters empty`, async () => {
    responses = [[{ number: 28, title: "v0.34.0", state: "open", ...counts }], ""];
    await assert.rejects(github.issuesInMilestone("v0.34.0"), /milestone.*v0\.34\.0/i);
  });
}
test("explicit zero milestone counters permit a genuinely empty issue response", async () => {
  responses = [[{ number: 28, title: "v0.34.0", state: "open", open_issues: 0, closed_issues: 0 }], ""];
  assert.deepEqual(await github.issuesInMilestone("v0.34.0"), []);
});
test("completion membership query explicitly proves empty using bounded REST data that includes PRs", async () => {
  responses = [[]];
  assert.equal(await github.milestoneHasNoOpenMembers(28), true);
  assert.deepEqual(requests, [["api", "repos/40oleg/github-fixture/issues?milestone=28&state=open&per_page=1"]]);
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
  responses = [new Error("gh api unavailable (HTTP 503)")];
  await assert.rejects(github.milestoneHasNoOpenMembers(28), /503/);
});
