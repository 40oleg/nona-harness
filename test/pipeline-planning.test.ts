import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { AgentResult, RunOptions } from "../src/agent.js";

Object.assign(process.env, { NONA_REPO: "owner/plan-fixture", NONA_REVIEW: "complex", NONA_MAX_SUBTASKS: "2" });
const plan = (title: string, complexity = "simple") => ({ complexity, rationale: "Fixture", subtasks: [
  { title, instructions: "Check the result", difficulty: "standard" },
] });
const success = (answer: unknown) => ({ ok: true, text: JSON.stringify(answer), costUsd: 0, turns: 1 });
let triage: AgentResult, deep: AgentResult;
let head: string, dirty: boolean, change: string;
let implementation: ((label: string) => AgentResult) | undefined;
let reviewAnswer: AgentResult | undefined;
let calls: RunOptions[], writes: string[];
mock.module("../src/agent.ts", { namedExports: { runAgent: async (options: RunOptions) => {
  calls.push(options);
  if (change === options.label + "-head") head = "b".repeat(40);
  if (change === options.label + "-files") dirty = true;
  if (options.label === "triage") return triage;
  if (options.label === "plan") return deep;
  if (options.label.startsWith("review")) return reviewAnswer ?? success({ verdict: "approve", summary: "OK", findings: [] });
  if (implementation) return implementation(options.label);
  dirty = true;
  return success("Implemented");
} } });
mock.module("../src/github.ts", { namedExports: {
  comment: async () => writes.push("comment"), holdPRForReview: async () => writes.push("draft"),
} });
mock.module("../src/git.ts", { namedExports: {
  workspaceHead: async () => head, workspaceClean: async () => !dirty,
  priorWork: async () => "Earlier commits", commitAll: async () => {
    if (!dirty) return false;
    writes.push("commit"); dirty = false;
    head = writes.filter(w => w === "commit").length.toString(16).padStart(40, "0");
    return true;
  },
  discardChanges: async () => writes.push("discard"),
} });
mock.module("../src/publication.ts", { namedExports: { publishProgress: async () => writes.push("push") } });
const { runPipeline } = await import("../src/pipeline.js");
const run = (resumed = false) => runPipeline({ number: 1, title: "Whole issue", body: "", url: "fixture" },
  { branch: "nona/issue-1", dir: ".", base: "main", resumed }, "codex", new AbortController().signal,
  { info() {}, warn() {}, error() {} });
beforeEach(() => {
  implementation = undefined; reviewAnswer = undefined;
  triage = success(plan("First"));
  deep = success(plan("Replanned"));
  calls = []; writes = []; head = "a".repeat(40); dirty = false; change = "";
});

for (const [reason, answer] of [
  ["error exit with valid JSON", { ...success(plan("Partial")), ok: false }],
  ["timed out", { ...success(plan("Partial")), timedOut: true }],
  ["error event", { ...success(plan("Partial")), error: "overloaded" }],
  ["invalid difficulty", success({ ...plan("Partial"), subtasks: [{ title: "Part", difficulty: "unknown" }] })],
  ["invalid instructions", success({ ...plan("Partial"), subtasks: [{ title: "Part", instructions: {}, difficulty: "standard" }] })],
  ["invalid complexity", success(plan("Partial", "difficult"))],
  ["empty task", success({ ...plan("Partial"), subtasks: [null] })],
  ["too many tasks", success({ ...plan("Partial"), subtasks: Array(3).fill(plan("Part").subtasks[0]) })],
  ["quoted sample", { ...success(null), text: "Example only: " + JSON.stringify(plan("Partial")) }],
] as const) {
  test("triage with " + reason + " is replaced in full", async () => {
    triage = answer;
    const result = await run();
    assert.match(result.body, /Replanned/);
    assert.doesNotMatch(result.body, /Partial/);
    assert.equal(calls.filter(o => !o.readOnly).length, 1);
  });
}

test("deep planning cannot drop the review required by complex triage", async () => {
  triage = success(plan("Initial", "complex"));
  const result = await run();
  assert.match(result.body, /Replanned/);
  assert.equal(result.reviewedHead, head);
  assert.deepEqual(writes, ["comment", "draft", "commit"]);
});

test("failed deep planning retains the complete complex triage", async () => {
  triage = success(plan("Original", "complex"));
  deep = { ...deep, ok: false };
  assert.match((await run()).body, /Original/);
});

test("unusable plans on a fresh branch require review of the whole issue", async () => {
  triage = deep = success({});
  const result = await run();
  assert.match(result.body, /Whole issue/);
  assert.equal(result.reviewedHead, head);
  assert.ok(!writes.includes("push"));
});

test("a resumed branch requires an explicit continue decision", async () => {
  triage = deep = success({ ...plan("Partial"), subtasks: [] });
  await assert.rejects(run(true), /prior.work|continue/i);
  assert.deepEqual(writes, []);
});

for (const scenario of ["triage-head", "triage-files", "plan-head", "review 1-files"]) {
  test("unexpected changes by " + scenario + " are retained and block publication", async () => {
    triage = success(plan("Initial", "complex"));
    change = scenario;
    await assert.rejects(run(), /changed|uncommitted/i);
    assert.ok(!writes.includes("push") && !writes.includes("discard"));
  });
}

test("every worker receives the checkout boundary and leaves Git writes to the host", async () => {
  triage = success(plan("Initial", "complex"));
  await run();
  assert.deepEqual(calls.map(o => o.label), ["triage", "plan", "impl 1/1", "review 1"]);
  for (const { label, prompt, readOnly } of calls) {
    assert.match(prompt, /never read, list, write or execute files outside this worktree/i, label);
    assert.match(prompt, /do not stage, commit, push/i, label);
    if (readOnly) assert.doesNotMatch(prompt, /run `npm ci`|commit your work/i);
  }
});

const answer = (text: string) => ({ ok: true, text, costUsd: 0, turns: 1 });
for (const verified of [true, false]) {
  test("a silent no-op step in a multi-step plan needs explicit evidence: " + verified, async () => {
    triage = success({ ...plan("First"), subtasks: [...plan("First").subtasks, ...plan("Second").subtasks] });
    implementation = label => {
      if (label === "impl 1/2") { dirty = true; return answer("Implemented first part."); }
      return answer(verified ? "Verified.\nNONA_RESULT: no-changes-needed" : "Unable to complete step.");
    };
    const out = await run();
    assert.equal(out.draft, !verified);
    assert.equal(out.noChangesNeeded, false);
    if (!verified) assert.match(out.body, /step 2.*no change/i);
    assert.equal(writes.filter(w => w === "push").length, 1);
  });
}

test("a continuation can verify work committed before the timeout", async () => {
  implementation = label => {
    if (label.endsWith("cont 1")) return answer("Verified previous changes.");
    dirty = true;
    return { ...answer("timed out"), timedOut: true, ok: false };
  };
  const out = await run();
  assert.equal(out.draft, false);
  assert.equal(writes.filter(w => w === "push").length, 1);
});

test("a fixer that makes no progress does not keep spending review rounds on the same head", async () => {
  triage = success(plan("Initial", "complex"));
  reviewAnswer = success({ verdict: "request_changes", summary: "broken", findings: [{severity: "blocking", comment: "fix this"}] });
  implementation = label => { dirty = label.startsWith("impl"); return answer("Done"); };
  const out = await run();
  assert.equal(out.draft, true);
  assert.deepEqual(calls.filter(o => o.label.startsWith("review") || o.label.startsWith("fix")).map(o => o.label),
    ["review 1", "fix 1"]);
});
