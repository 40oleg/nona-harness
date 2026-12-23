import assert from "node:assert/strict";
import { after, test } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const directory = mkdtempSync(join(tmpdir(), "nona-release-config-"));
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("NONA_")));
function load(overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), "--input-type=module", "-e",
    `const { config } = await import(${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)}); console.log(JSON.stringify(config));`,
  ], { cwd: directory, env: { ...baseEnv, NONA_REPO: "40oleg/config-fixture", ...overrides }, encoding: "utf8", timeout: 5_000 });
}
after(() => rmSync(directory, { recursive: true, force: true }));

for (const value of ["-1", "NaN", "1.5"]) {
  test(`startup rejects NONA_WORK_AHEAD=${value} instead of authorizing future work`, () => {
    const result = load({ NONA_WORK_AHEAD: value });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /NONA_WORK_AHEAD.*0/);
  });
}
test("explicit work-ahead config enables a bounded number of following milestones", () => {
  assert.notEqual(load({ NONA_WORK_AHEAD: "3" }).status, 0);
  const result = load({ NONA_REPO: "nona-friends/nona", NONA_WORK_AHEAD: "3" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).workAhead, 3);
});
test("default startup grants no work-ahead", () => {
  const result = load();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).workAhead, 0);
  assert.equal(JSON.parse(result.stdout).releaseEnforcementFloorConfigured, false);
  assert.deepEqual(JSON.parse(result.stdout).releaseIssueLabels, ["documentation"]);
});
for (const overrides of [
  { NONA_RELEASE_ENFORCEMENT_FLOOR: "latest" },
  { NONA_RELEASE_WORKFLOW: "" },
  { NONA_RELEASE_REQUIRED_ASSETS: "not-json" },
  { NONA_RELEASE_REQUIRED_ASSETS: '[""]' },
  { NONA_RELEASE_REQUIRED_ASSETS: '["nona-{unknown}.zip"]' },
  { NONA_RELEASE_ISSUE_LABELS: "not-json" },
  { NONA_RELEASE_ISSUE_LABELS: '[]' },
  { NONA_RELEASE_ISSUE_LABELS: '[""]' },
  { NONA_RELEASE_ISSUE_LABELS: '[" documentation "]' },
  { NONA_RELEASE_ISSUE_LABELS: '[123]' },
  { NONA_RELEASE_ISSUE_LABELS: '["documentation","bug"]' },
  { NONA_REPO: "40oleg/nona", NONA_RELEASE_ISSUE_LABELS: '["complex"]' },
] as Record<string, string>[]) {
  test(`invalid ${Object.keys(overrides)[0]} fails startup closed`, () => {
    const result = load(overrides);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /NONA_RELEASE_/);
  });
}
test("committed Nona settings configure all nine required uploads and the historical floor", () => {
  mkdirSync(join(directory, "repos"), { recursive: true });
  cpSync(new URL("../repos/40oleg__nona.env", import.meta.url), join(directory, "repos", "40oleg__nona.env"));
  const result = load({ NONA_REPO: "nona-friends/nona" });
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(result.stdout);
  assert.equal(settings.releaseEnforcementFloor, "v0.34.0");
  assert.equal(settings.releaseEnforcementFloorConfigured, true);
  assert.equal(settings.repo, "nona-friends/nona");
  assert.equal(settings.repoEnvFile, "repos/40oleg__nona.env");
  assert.equal(settings.testConcurrency, 1);
  assert.equal(settings.adoptVersionIssues, false);
  assert.equal(settings.releaseWorkflow, "release.yml");
  assert.deepEqual(settings.releaseIssueLabels, ["documentation", "complex"]);
  assert.deepEqual(settings.releaseRequiredAssets, [
    "nona-{version}-win32-x64.zip", "nona-{version}-linux-x64.tar.gz",
    "nona-{version}-darwin-x64.tar.gz", "nona-{version}-darwin-arm64.tar.gz",
    "nona-{version}-linux-arm64.tar.gz", "nona-{version}-win32-arm64.zip",
    "nona-{version}-freebsd-x64.tar.gz", "nona-{version}-openbsd-x64.tar.gz", "SHA256SUMS",
  ]);
});

for (const [key, value] of Object.entries({
  NONA_REPO: "owner/subdir/project",
  NONA_DASHBOARD: "yes", NONA_DASHBOARD_PORT: "65536", NONA_POLL_INTERVAL: "NaN", NONA_HEARTBEAT: "-1", NONA_GH_HEARTBEAT: "Infinity",
  NONA_AGENT_TIMEOUT: "40000", NONA_MAX_PARALLEL: "0", NONA_MAX_TURNS: "0.5",
  NONA_MAX_SUBTASKS: "0", NONA_STEP_CONTINUATIONS: "-1", NONA_VERSION_RETRIES: "abc",
  NONA_REVIEW_ROUNDS: "NaN", NONA_TEST_CONCURRENCY: "-1", NONA_CI_FIX_ATTEMPTS: "1.5",
  NONA_VERSION_SIZE: " ", NONA_REVIEW: "complexe", NONA_TEST_POLICY: "all",
  NONA_AUTO_MERGE: "tru", NONA_PRIORITY: "normal_priority", NONA_MERGE_METHOD: "fast",
  NONA_CLAIM_LABEL: "nona-agent:wip", NONA_NETWORK_PAUSE: "NaN", NONA_RATE_LIMIT_PAUSE: "-1",
})) {
  test("invalid " + key + " fails before controller startup", () => {
    const result = load({ [key]: value });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(key));
  });
}

test("zero retries, unlimited CI fixes and fractional timeouts remain usable", () => {
  const result = load({ NONA_VERSION_RETRIES: "0", NONA_STEP_CONTINUATIONS: "0", NONA_REVIEW_ROUNDS: "0",
    NONA_CI_FIX_ATTEMPTS: "0", NONA_AGENT_TIMEOUT: "0.25", NONA_HEARTBEAT: "0.5" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).agentTimeoutMin, 0.25);
});

for (const repo of ["40oleg/nona", "nona-friends/Nona"]) {
  test(repo + " never auto-adopts the owner's unqueued issues", () => {
    const result = load({ NONA_REPO: repo });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).adoptVersionIssues, false);
    const override = load({ NONA_REPO: repo, NONA_ADOPT_VERSION_ISSUES: "true" });
    assert.notEqual(override.status, 0);
    assert.match(override.stderr, /NONA_ADOPT_VERSION_ISSUES/);
  });
}

test("the Nona organization name inherits release requirements and blocked claims and the configured commit identity", () => {
  mkdirSync(join(directory, "repos"), { recursive: true });
  cpSync(new URL("../repos/40oleg__nona.env", import.meta.url), join(directory, "repos", "40oleg__nona.env"));
  const old = JSON.parse(load({ NONA_REPO: "40oleg/nona"}).stdout);
  const current = JSON.parse(load({ NONA_REPO: "nona-friends/nona"}).stdout);
  assert.equal(current.claimLabel, "blocked");
  assert.deepEqual(current.releaseRequiredAssets, old.releaseRequiredAssets);
  assert.deepEqual(current.releaseIssueLabels, old.releaseIssueLabels);
  assert.equal(current.releaseEnforcementFloor, "v0.34.0");
  assert.equal(current.gitAuthor, "helgus <oleg.merkulov701@gmail.com>");
  assert.equal(current.gitAuthor, old.gitAuthor);
  const bad = load({ NONA_REPO: "nona-friends/nona", NONA_GIT_AUTHOR: "nona <nona@users.noreply.github.com>" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /NONA_GIT_AUTHOR/);
  const custom = JSON.parse(load({ NONA_REPO: "nona-friends/Nona", NONA_CLAIM_LABEL: "taken",
    NONA_RELEASE_ENFORCEMENT_FLOOR: "v0.40.0", NONA_RELEASE_REQUIRED_ASSETS: '["native"]'}).stdout);
  assert.equal(custom.claimLabel, "taken");
  assert.equal(custom.releaseEnforcementFloor, "v0.40.0");
  assert.deepEqual(custom.releaseRequiredAssets, ["native"]);
});
