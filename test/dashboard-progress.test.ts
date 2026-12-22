import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseProgress, type ReleaseEvidence, type ReleaseScope } from "../src/dashboard-progress.js";

const scope: ReleaseScope = {
  number: 34, version: "v0.39.0", closed: false,
  members: [
    { number: 1, title: "Small fix", state: "CLOSED", labels: ["bug"], release: false },
    { number: 2, title: "Complex enhancement", state: "OPEN", labels: ["complex"], release: false },
    { number: 3, title: "Cancelled", state: "CLOSED", stateReason: "not_planned", labels: ["complex"], release: false },
    { number: 4, title: "Release", state: "OPEN", labels: [], release: true },
  ],
};
const evidence: ReleaseEvidence = { benchmark: { fraction: 0.45, detail: "Preview in progress", runId: 50, provisional: true },
  mainChecks: { passed: 0, total: 0 }, tag: false, workflow: { fraction: 0, detail: "Pending" }, published: false,
  assets: { uploaded: 0, required: 9 }, publicationVerified: false };

test("readiness uses weighted implementation, actual CI checks, merge and benchmark evidence instead of counting closed issues", () => {
  const initial = releaseProgress(scope, [], [], "nona-agent", evidence);
  const active = releaseProgress(scope, [], [{ issue: 2, phase: "impl 2/3" }], "nona-agent", evidence);
  const pr = { issue: 2, total: 100, passed: 50, pending: 40, failed: 0, neutral: 10, draft: false };
  const checked = releaseProgress(scope, [pr], [], "nona-agent", evidence);
  assert.ok(initial.percent < active.percent && active.percent < checked.percent);
  assert.equal(checked.excluded, 1);
  assert.equal(checked.totalWeight, 4);
  assert.equal(checked.issues[1].weight, 3);
  assert.equal(checked.steps.find(step => step.title === "Release benchmark")?.earned, 3.6);
  assert.equal(checked.benchmarkRun, 50);
  assert.equal(checked.provisional, true);
  const allChecks = releaseProgress(scope, [{ ...pr, passed: 90, pending: 0, verified: false }], [], "nona-agent");
  const integrated = releaseProgress(scope, [{ ...pr, passed: 90, pending: 0, verified: true }], [], "nona-agent");
  assert.ok(allChecks.percent < integrated.percent, "current integration is needed for all CI points");
  assert.ok(integrated.percent < 100);
});

test("100 percent requires all engineering, benchmark and publication stages including assets and milestone closure", () => {
  const complete = { ...scope, closed: true, members: scope.members.map(member => ({ ...member, state: "CLOSED" as const })) };
  const published: ReleaseEvidence = { ...evidence, benchmark: { fraction: 1, detail: "Passed" },
    mainChecks: { passed: 7, total: 7 }, tag: true, workflow: { fraction: 1, detail: "Passed" }, published: true,
    assets: { uploaded: 9, required: 9 }, publicationVerified: true };
  assert.equal(releaseProgress(complete, [], [], "nona-agent", published).percent, 100);
  assert.ok(releaseProgress({ ...complete, openMembers: 1 }, [], [], "nona-agent", published).percent < 100);
  assert.ok(releaseProgress(complete, [], [], "nona-agent", { ...published, assets: { uploaded: 8, required: 9 },
    publicationVerified: false }).percent < 100);
});

test("an empty placeholder milestone earns no engineering points", () => {
  assert.equal(releaseProgress({ ...scope, members: [] }, [], [], "nona-agent").percent, 0);
});
