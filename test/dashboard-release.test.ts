import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { ReleaseScope } from "../src/dashboard-progress.js";

const sha = "a".repeat(40);
const tag = "v1.0.0";
const scope: ReleaseScope = { version: tag, number: 1, closed: true, members: [
  { number: 42, title: "Release", release: true, labels: [], state: "CLOSED" },
] };
const run = {
  id: 99, name: "check", event: "push", head_sha: sha, head_branch: "main",
  status: "completed", conclusion: "success", run_started_at: "2026-10-31T00:00:00Z", run_attempt: 1,
};
let reads = 0;
let failed = false;
mock.module("../src/config.ts", { namedExports: {
  config: { repo: "owner/repo", baseBranch: "main", releaseWorkflow: "release.yml", releaseRequiredAssets: ["file-{tag}"] },
  isNona: false,
} });
mock.module("../src/github.ts", { namedExports: {
  tagCommit: async () => { reads++; return sha; },
  releaseForTag: async () => ({
    tag_name: tag, draft: false, published_at: "2026-10-31T12:00:00Z",
    assets: [{ name: "file-v1.0.0", state: "uploaded", size: 5 }],
  }),
  releaseWorkflowRuns: async () => [{ ...run, head_branch: tag, conclusion: failed ? "failure" : "success" }],
  maintenanceAPI: async (url: string) => {
    if (url.includes("release-benchmark.yml")) return { workflow_runs: [
      { ...run, id: 100, head_sha: "b".repeat(40), head_branch: "nona/issue-42" }, run,
    ] };
    assert.ok(url.includes("head_sha=" + sha));
    return { total_count: 3, workflow_runs: [
      run, { ...run, id: 75, run_attempt: 2, run_started_at: "2026-10-31T01:00:00Z", conclusion: "failure" },
      { ...run, head_branch: tag, name: "release" },
    ] };
  },
} });

test("dashboard follows the tag, selects current attempts and never primes release authorization", async () => {
  const { dashboardReleaseEvidence } = await import("../src/dashboard-release.js");
  const { readReleaseStatus, releaseMetadata } = await import("../src/release-status.js");
  const observed = await dashboardReleaseEvidence(scope);
  assert.equal(observed.publicationVerified, true);
  assert.deepEqual(observed.mainChecks, { total: 1, passed: 0 });
  assert.equal(observed.benchmark.runId, run.id);
  assert.equal(observed.benchmark.provisional, false);
  assert.equal(reads, 1);
  failed = true;
  assert.equal((await readReleaseStatus(tag)).complete, false);
  assert.equal(reads, 2);
  const malformed = releaseMetadata(tag, {
    id: 1, tag_name: tag, draft: false, published_at: "invalid",
    assets: [{ name: "file-v1.0.0", state: "uploaded", size: Infinity }],
  }, ["file-{tag}"]);
  assert.equal(malformed.published, false);
  assert.equal(malformed.assets.uploaded, 0);
});
