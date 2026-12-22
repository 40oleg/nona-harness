import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/nona";
const url = "https://github.com/40oleg/nona/pull/11";
const head = "a".repeat(40);
const issue = { number: 1, title: "fix", body: "", url: "https://github.com/40oleg/nona/issues/1",
  labels: [{ name: "bug" }, { name: "complex" }], milestone: { number: 35, title: "v0.35.0" } };
const branch = "nona/issue-1";
const identity = { url, state: "OPEN", headRepository: { name: "nona", nameWithOwner: "40oleg/nona" },
  isCrossRepository: false, baseRefName: "main", headRefName: branch };
let rows: unknown[];
let pr: any;
let writes: string[];
let ignorePatch: boolean;
const liveRef = (sha: string) => ({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } });
let ref: ReturnType<typeof liveRef>;
let refReads: number;
let waits: number[];
let afterWait: (() => void) | undefined;
mock.module("node:timers/promises", { namedExports: {
  setTimeout: async (ms: number) => { waits.push(ms); afterWait?.(); },
} });
mock.module("../src/sh.ts", { namedExports: { sh: async (command: string, args: string[]) => {
  assert.equal(command, "gh");
  if (args[0] === "pr" && args[1] === "list") return JSON.stringify(rows);
  if (args[0] === "pr" && args[1] === "view") return JSON.stringify(pr);
  if (args[0] === "api" && args[1] === `repos/40oleg/nona/git/ref/heads/${branch}`) {
    assert.equal(args.length, 2);
    refReads++;
    return JSON.stringify(ref);
  }
  writes.push(args.join(" "));
  if (args[0] === "pr" && args[1] === "ready") pr.isDraft = args.includes("--undo");
  else if (args.includes("PATCH")) {
    if (!ignorePatch) {
      if (args.includes("milestone=35")) pr.milestone = issue.milestone;
      const body = args.find(arg => arg.startsWith("body="));
      if (body) pr.body = body.slice(5);
    }
  } else if (args.includes("POST")) pr.labels.push(...args.filter(arg => arg.startsWith("labels[]=")).map(arg => ({ name: arg.slice(9) })));
  else if (args.includes("DELETE")) pr.labels = pr.labels.filter((l: {name: string}) => !args.some(arg => arg.endsWith("/labels/" + l.name)));
  else throw new Error("unexpected mutation " + args.join(" "));
  return "{}";
} } });
const github = await import("../src/github.js");
beforeEach(() => { rows = [identity]; writes = []; ignorePatch = false;
  ref = liveRef(head); refReads = 0; waits = []; afterWait = undefined;
  pr = { ...identity, headRefOid: head, body: "stale", isDraft: false,
    labels: [{ name: "documentation" }, { name: "owner-topic" }], milestone: null }; });
test("lookup cannot reuse a foreign head or a different base", async () => {
  rows = [{ ...identity, headRepository: { name: "nona", nameWithOwner: "other/nona" }, isCrossRepository: true }];
  assert.equal(await github.findOpenPR(branch, "main"), null);
  rows = [{ ...identity, baseRefName: "future" }];
  await assert.rejects(github.findOpenPR(branch, "main"));
  rows = [{ ...identity, headRepository: { name: "nona", nameWithOwner: "other/nona" } }];
  await assert.rejects(github.findOpenPR(branch, "main"));
  rows = [identity];
  assert.equal(await github.findOpenPR(branch, "main"), url);
});
test("a resumed PR becomes draft, inherits type and milestone and keeps owner labels", async () => {
  await github.stagePR(url, issue, branch, "main", "new report", ["full-ci"]);
  assert.match(writes[0], /ready.*--undo/);
  assert.equal(pr.isDraft, true);
  assert.equal(pr.body, "Closes #1\n\nnew report");
  assert.equal(pr.milestone.title, "v0.35.0");
  assert.deepEqual(pr.labels.map((l: any) => l.name).sort(), ["bug", "complex", "full-ci", "owner-topic"]);
  await github.finishPR(url, issue, branch, "main", "new report", ["full-ci"], false, head);
  assert.equal(pr.isDraft, false);
});
test("hosted evidence drafts cannot close issues from generated text", async () => {
  const body = "<!-- nona-hosted-evidence -->\nFixes #3 and resolves #1";
  await github.stagePR(url, issue, branch, "main", body, ["full-ci"]);
  assert.equal(pr.body, "Related to #1\n\n<!-- nona-hosted-evidence -->\nRelated to #3 and Related to #1");
  assert.equal(pr.isDraft,true);
  rows = [pr];
  assert.equal((await github.listHarnessPRs("main"))[0].evidencePending,true);
});
test("missing metadata read-back or a changed remote head prevents readiness", async () => {
  ignorePatch = true;
  await assert.rejects(github.stagePR(url, issue, branch, "main", "new report", []));
  assert.ok(pr.isDraft);
  ignorePatch = false;
  await github.stagePR(url, issue, branch, "main", "new report", []);
  await assert.rejects(github.finishPR(url, issue, branch, "main", "new report", [], false, "b".repeat(40)));
  assert.ok(pr.isDraft);
});

const previous = "b".repeat(40);
async function stagedDraft() {
  await github.stagePR(url, issue, branch, "main", "report", ["full-ci"]);
  writes = [];
}
const promote = (guard?: () => Promise<void>) =>
  github.finishPR(url, issue, branch, "main", "report", ["full-ci"], false, head, guard);

test("a lagging PR catches up with the live branch without replaying publication writes", async () => {
  await stagedDraft();
  pr.headRefOid = previous;
  afterWait = () => {
    assert.equal(refReads, waits.length);
    assert.deepEqual(writes, []);
    if (waits.length === 2) pr.headRefOid = head;
  };
  let guards = 0;
  await promote(async () => { guards++; });
  assert.equal(waits.length, 2);
  assert.equal(guards, 1);
  assert.deepEqual(writes, [`pr ready ${url} -R 40oleg/nona`]);
  assert.equal(pr.isDraft, false);
});
test("permanent PR head lag has a bounded wait and never promotes the draft", async () => {
  await stagedDraft();
  pr.headRefOid = previous;
  await assert.rejects(promote(), /metadata changed \(head\)/);
  assert.ok(waits.length > 0 && waits.length <= 4);
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 6000);
  assert.deepEqual(writes, []);
});
test("a live branch change while the PR is stale stops the next wait", async () => {
  await stagedDraft();
  pr.headRefOid = previous;
  afterWait = () => { ref = liveRef("c".repeat(40)); };
  await assert.rejects(promote(), /branch head/);
  assert.equal(waits.length, 1);
  assert.deepEqual(writes, []);
});
test("a matching PR SHA cannot authorize another ref or a non-commit object", async () => {
  await stagedDraft();
  ref.ref = "refs/heads/nona/issue-2";
  await assert.rejects(promote(), /branch head/);
  ref = liveRef(head);
  ref.object.type = "tag";
  await assert.rejects(promote(), /branch head/);
  assert.deepEqual(waits, []);
  assert.deepEqual(writes, []);
});
for (const [field, change] of [
  ["body", () => { pr.body = "private replacement"; }],
  ["draft", () => { pr.isDraft = false; }],
  ["labels", () => { pr.labels = pr.labels.filter((l: { name: string }) => l.name !== "full-ci"); }],
  ["milestone", () => { pr.milestone = { ...issue.milestone, number: 36 }; }],
] as const) {
  test(`a ${field} change during PR head lag stops publication immediately`, async () => {
    await stagedDraft();
    pr.headRefOid = previous;
    afterWait = change;
    await assert.rejects(promote(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(field));
      assert.doesNotMatch(error.message, /private replacement|report/);
      return true;
    });
    assert.equal(waits.length, 1);
    assert.deepEqual(writes, []);
  });
}
test("the draft metadata and live branch are rechecked after the ownership guard", async () => {
  await stagedDraft();
  await assert.rejects(promote(async () => { ref = liveRef(previous); }), /branch head/);
  ref = liveRef(head);
  await assert.rejects(promote(async () => { pr.body = "edited during guard"; }), /metadata changed \(body\)/);
  assert.deepEqual(waits, []);
  assert.deepEqual(writes, []);
});
test("ambiguous source issue types stop writes before a reused PR can change", async () => {
  const bad = { ...issue, labels: [...issue.labels, {name: "enhancement"}] };
  await assert.rejects(github.stagePR(url, bad, branch, "main", "report", []));
  assert.deepEqual(writes, []);
});
test("an ownership change stops promotion after metadata verification", async () => {
  await github.stagePR(url, issue, branch, "main", "report", []);
  await assert.rejects(github.finishPR(url, issue, branch, "main", "report", [], false, head, async () => {
    throw new Error("lost claim");
  }), /lost claim/);
  assert.ok(pr.isDraft);
});

test("the planned milestone is verified by number as well as title", async () => {
  pr.milestone = { ...issue.milestone, number: 36 };
  await github.stagePR(url, issue, branch, "main", "report", []);
  assert.equal(pr.milestone.number, 35);
});

test("GitHub CRLF body read-back preserves the same PR report", async () => {
  await github.stagePR(url, issue, branch, "main", "report\r\nLine two", []);
  pr.body = pr.body.replace(/\r?\n/g, "\r\n");
  await github.finishPR(url, issue, branch, "main", "report\r\nLine two", [], true, head);
});
test("Nona accepts only the completed integration check for the current main revision", () => {
  const base = "b".repeat(40);
  const gate = { name: "Integrated " + base, workflowName: "PR validation", status: "COMPLETED", conclusion: "SUCCESS" };
  const state = (...checks: unknown[]) => github.integrationState({baseRefName: "main", baseRefOid: base, statusCheckRollup: checks});
  assert.equal(state(gate), "verified");
  assert.equal(state({...gate, name: "quick"}), "unverified");
  assert.equal(state({...gate, name: "Integrated " + head}), "stale");
  assert.equal(state({...gate, workflowName: "other"}), "unverified");
  assert.equal(state({...gate, status: "QUEUED"}), "unverified");
  assert.equal(state(gate, {...gate, conclusion: "SKIPPED"}), "unverified");
  assert.equal(state(gate, {...gate, conclusion: "FAILURE"}), "unverified");
  assert.equal(state({...gate, conclusion: "SKIPPED"}, gate), "unverified");
  assert.equal(github.integrationState({baseRefName: "nona/issue-2", baseRefOid: base, statusCheckRollup: [gate]}), "unverified");
});
