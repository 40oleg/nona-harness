import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/pipeline-fixture";
process.env.NONA_REVIEW = "all";
process.env.NONA_REVIEW_ROUNDS = "0";
const events: string[] = [];
const marker = "NONA_RESULT: no-changes-needed";
const approved = { verdict: "approve", summary: "Verified.", findings: [] };
let verdict: { ok: boolean; text: string };
let summary: string;
let redo: boolean;
let reviewThrows: boolean;
let head: string;
let reviewerMovesHead: boolean;
let emptyComplexRedo: boolean;
let emptyResume: boolean;
let files = ["src/program.ts"];
mock.module("../src/agent.ts", { namedExports: { runAgent: async ({ label }: { label: string }) => {
  events.push(label);
  if (label === "triage") return { ok: true, text: JSON.stringify({ prior_work: redo ? "redo" : "continue",
    complexity: emptyComplexRedo ? "complex" : "simple",
    subtasks: emptyComplexRedo || emptyResume ? [] : [{ title: "Verify", difficulty: "trivial" }] }) };
  if (label.startsWith("review")) {
    if (reviewerMovesHead) head = "b".repeat(40);
    if (reviewThrows) throw new Error("reviewer disconnected");
    return verdict;
  }
  return { ok: true, text: summary };
} } });
mock.module("../src/github.ts", { namedExports: { comment: async () => {},
  findOpenPR: async () => { events.push("existing"); return "https://github.com/40oleg/nona/pull/1"; },
  holdPRForReview: async () => { events.push("draft-before-review"); } } });
mock.module("../src/git.ts", { namedExports: { commitAll: async () => {
  if (summary === "Implemented") head = "c".repeat(40);
}, workspaceClean: async () => true,
  changedFiles: async () => files,
  workspaceHead: async () => head,
  priorWork: async () => "previous commits", resetToBase: async () => { events.push("reset"); } } });
mock.module("../src/publication.ts", { namedExports: { publishProgress: async () => { events.push("push"); } } });
const { config } = await import("../src/config.js");
const { runPipeline } = await import("../src/pipeline.js");
const issue = { number: 2, title: "verify", body: "", url: "fixture" };
const ws = { branch: "nona/issue-2", base: "main", dir: "fixture", resumed: false };
const logs = { info() {}, warn() {}, error() {} };
const run = () => runPipeline(issue, { ...ws, resumed: redo }, "codex", new AbortController().signal, logs);
beforeEach(() => { events.length = 0; summary = "Already verified.\n" + marker; redo = false;
  reviewerMovesHead = false; emptyComplexRedo = false; emptyResume = false; head = "a".repeat(40);
  verdict = { ok: true, text: JSON.stringify(approved) }; reviewThrows = false; });

for (const [name, response] of [
  ["failed reviewer", { ok: false, text: JSON.stringify(approved) }],
  ["unparseable", { ok: true, text: "timeout" }],
  ["quoted example", { ok: true, text: "Example only: " + JSON.stringify(approved) }],
  ["unknown verdict", { ok: true, text: JSON.stringify({ ...approved, verdict: "pending" }) }],
  ["missing findings", { ok: true, text: JSON.stringify({ ...approved, findings: undefined }) }],
  ["missing summary", { ok: true, text: JSON.stringify({ ...approved, summary: "" }) }],
  ["bad finding", { ok: true, text: JSON.stringify({ ...approved, findings: [null] }) }],
  ["approval with blocking findings", { ok: true, text: JSON.stringify({ ...approved, findings: [{ severity: "blocking", comment: "broken" }] }) }],
  ["request without blocking findings", { ok: true, text: JSON.stringify({ ...approved, verdict: "request_changes" }) }],
] as const) {
  test(name + " keeps the outcome draft and prevents verified closure", async () => {
    verdict = response;
    const result = await run();
    assert.equal(result.draft, true);
    assert.equal(result.noChangesNeeded, false);
    assert.ok(!events.includes("push"), "unreviewed progress must stay local");
  });
}
test("reports use relative file references for Windows worktrees and keep unrelated links intact", async () => {
  const dir = "C:\\Dev A\\repo.test\\issue-2";
  summary = "[code](c:/Dev A/repo.test/issue-2/src/a.ts:55) and " +
    "[tests](file:///C:/Dev%20A/repo.test/issue-2/tests/check.ts:21:4)\n" +
    "https://example.test/Dev%20A/repo.test/issue-2/src/a.ts:55";
  verdict.text = JSON.stringify({ ...approved, summary: "Checked " + dir + "\\src\\a.ts:55" });
  const out = await runPipeline(issue, { ...ws, dir }, "codex", new AbortController().signal, logs);
  assert.ok(out.body.includes("[code](./src/a.ts#L55) and [tests](./tests/check.ts#L21)"));
  assert.ok(out.body.includes("https://example.test/Dev%20A/repo.test/issue-2/src/a.ts:55"));
  assert.ok(out.body.includes("Checked .\\src\\a.ts:55"));
  assert.doesNotMatch(out.body, /[Cc]:[\\/]|file:\/\//);
});
test("review holds keep the finding but omit the checkout path", async () => {
  const dir = "/work/a[b]/issue-2";
  summary = "See " + dir + "/src/a.ts and /work/a[b]/issue-20/src/b.ts\n" +
    "[tests](file:///work/a[b]/issue-2/tests/a.ts:9) https://example.test/work/a[b]/issue-2/src/a.ts";
  verdict.text = JSON.stringify({ verdict: "request_changes", summary: "Review " + dir + "/file.ts",
    findings: [{ severity: "blocking", comment: "Check " + dir + "/src/x.ts" }] });
  const out = await runPipeline(issue, { ...ws, dir }, "codex", new AbortController().signal, logs);
  assert.equal(out.draft, true);
  assert.ok(out.body.includes("See ./src/a.ts and /work/a[b]/issue-20/src/b.ts"));
  assert.ok(out.body.includes("[tests](./tests/a.ts#L9) https://example.test/work/a[b]/issue-2/src/a.ts"));
  assert.ok(out.reviewFailure?.includes("Check ./src/x.ts"));
  assert.equal(out.reviewFailure?.includes(dir), false);
});
test("a complete affirmative review permits verification from the final marker line", async () => {
  verdict.text = "\x60\x60\x60json\n" + JSON.stringify(approved) + "\n\x60\x60\x60";
  const out = await run();
  assert.equal(out.draft, false);
  assert.equal(out.reviewedHead, head);
  assert.equal(out.noChangesNeeded, true);
  assert.ok(!events.includes("push"));
});
test("quoted or superseded no-change markers do not authorize closing an issue", async () => {
  for (summary of [marker + "\nActually blocked.", "An example is " + marker, "> " + marker]) {
    assert.equal((await run()).noChangesNeeded, false);
  }
});
test("a planner redo holds prior work and its PR for a coordinator", async () => {
  redo = true;
  await assert.rejects(run, /redo.*preserv/i);
  assert.ok(!events.includes("reset") && !events.includes("push"));
});
test("an explicit complex redo without subtasks holds before deep planning or fallback", async () => {
  redo = true; emptyComplexRedo = true;
  await assert.rejects(run, /redo.*preserv/i);
  assert.ok(!events.includes("plan") && !events.includes("impl 1/1") && !events.includes("push"));
});
test("a reviewer-created commit is retained and cannot approve itself", async () => {
  reviewerMovesHead = true;
  await assert.rejects(run, /review.*head.*chang/i);
  assert.equal(head, "b".repeat(40));
  assert.equal(events.at(-1), "review 1", "retain all evidence after the unexpected commit");
});
test("a resumed ready PR is held before implementation even when the reviewer disconnects", async () => {
  reviewThrows = true;
  await assert.rejects(runPipeline(issue, { ...ws, resumed: true }, "codex", new AbortController().signal, logs), /disconnected/);
  assert.ok(events.indexOf("draft-before-review") >= 0 && events.indexOf("draft-before-review") < events.indexOf("impl 1/1"));
  assert.ok(!events.includes("push"));
});
test("empty implementation cannot enter a review loop", async () => {
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    files = [];
    summary = "Done";
    await assert.rejects(run, /No implementation diff/);
    assert.ok(!events.includes("review 1"));
    summary = marker;
    assert.equal((await run()).noChangesNeeded, true);
  } finally { config.repo = repo; files = ["src/program.ts"]; }
});
test("only explicit hosted approval with an exact head can publish evidence drafts", async () => {
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    summary = "Implemented";
    const response = { ...approved, verdict: "approve_for_ci", hostedEvidence: "Collect the Linux benchmark receipt" };
    verdict = { ok: true, text: JSON.stringify(response) };
    const out = await run();
    assert.equal(out.reviewedHead, head);
    assert.equal(out.draft, true);
    assert.equal(out.hostedEvidence, response.hostedEvidence);
    assert.equal(out.noChangesNeeded, false);
    assert.match(out.body, /^<!-- nona-hosted-evidence -->/);
    verdict.text = JSON.stringify({...response, findings:[{severity:"blocking",comment:"missing implementation"}]});
    assert.equal((await run()).hostedEvidence, undefined);
    verdict.text = JSON.stringify({...response, hostedEvidence:" "});
    assert.equal((await run()).reviewedHead, undefined);
  } finally { config.repo = repo; }
});
test("hosted approval cannot promote a step with neither a commit nor verified no-change evidence", async () => {
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    summary = "Unverified";
    verdict.text = JSON.stringify({ ...approved, verdict: "approve_for_ci", hostedEvidence: "Run Linux CI" });
    const out = await run();
    assert.equal(out.draft, true);
    assert.equal(out.hostedEvidence, undefined);
    assert.doesNotMatch(out.body, /<!-- nona-hosted-evidence -->/);
    assert.match(out.body, /Incomplete steps/);
    assert.match(out.reviewFailure!, /Step 1 produced no change/);
    assert.doesNotMatch(out.reviewFailure!, /requests changes|opened as draft/);
  } finally { config.repo = repo; }
});
test("an explicit post-publication measurement requires a separate exact hosted review", async () => {
  const original = { repo: config.repo, review: config.review };
  const pending = "NONA_RESULT: hosted-evidence-required";
  const resumed = () => runPipeline(issue, { ...ws, resumed: true }, "codex", new AbortController().signal, logs);
  try {
    config.repo = "nona-friends/nona";
    summary = "Collect the benchmark after opening the PR.\n" + pending;
    const ordinary = await resumed();
    assert.equal(ordinary.noChangesNeeded, false);
    assert.equal(ordinary.draft, true);
    assert.equal(ordinary.hostedEvidence, undefined);
    verdict.text = JSON.stringify({ ...approved, verdict: "approve_for_ci", hostedEvidence: "Run json-benchmark" });
    const out = await resumed();
    assert.equal(out.draft, true);
    assert.equal(out.reviewedHead, head);
    assert.equal(out.hostedEvidence, "Run json-benchmark");
    assert.match(out.body, /^<!-- nona-hosted-evidence -->/);
    assert.doesNotMatch(out.body, /NONA_RESULT|Incomplete steps/);
    assert.equal(out.noChangesNeeded, false);
    files = [];
    await assert.rejects(resumed, /No implementation diff/);
    files = ["src/program.ts"];
    for (summary of ["> " + pending, pending + "\nNot ready."]) {
      assert.equal((await resumed()).hostedEvidence, undefined);
    }
    summary = pending;
    config.review = "none";
    const unreviewed = await resumed();
    assert.equal(unreviewed.draft, true);
    assert.equal(unreviewed.hostedEvidence, undefined);
  } finally { Object.assign(config, original); files = ["src/program.ts"]; }
});
test("a resumed Nona plan without local steps still reviews the retained commits", async () => {
  const original = { repo: config.repo, review: config.review };
  try {
    config.repo = "nona-friends/nona";
    config.review = "complex";
    emptyResume = true;
    verdict.text = JSON.stringify({ ...approved, verdict: "approve_for_ci", hostedEvidence: "Measure baseline" });
    const out = await runPipeline(issue, { ...ws, resumed: true }, "codex", new AbortController().signal, logs);
    assert.ok(events.includes("review 1") && !events.includes("impl 1/1"));
    assert.equal(out.reviewedHead, head);
    assert.equal(out.hostedEvidence, "Measure baseline");
    assert.equal(out.noChangesNeeded, false);
    assert.equal(out.draft, true);
  } finally { Object.assign(config, original); }
});
test("unchanged fixes stop after one review", async () => {
  const limit = config.reviewRounds;
  try {
    config.reviewRounds = 5;
    verdict.text = JSON.stringify({...approved, verdict:"request_changes", findings:[{severity:"blocking",comment:"broken"}]});
    assert.equal((await run()).draft, true);
    assert.ok(events.includes("fix 1") && !events.includes("review 2"));
  } finally { config.reviewRounds = limit; }
});
test("an active Nona PR gets no intermediate pushes even without a review round", async () => {
  const original = { repo: config.repo, review: config.review };
  try {
    config.repo = "nona-friends/nona";
    config.review = "none";
    summary = "Implemented";
    await run();
    assert.ok(events.includes("existing"));
    assert.ok(!events.includes("push"));
  } finally {
    Object.assign(config, original);
  }
});
