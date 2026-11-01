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

for (const value of ["1", "2", "-1", "NaN"]) {
  test(`startup rejects NONA_WORK_AHEAD=${value} instead of authorizing future work`, () => {
    const result = load({ NONA_WORK_AHEAD: value });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /NONA_WORK_AHEAD.*0/);
  });
}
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
  const result = load({ NONA_REPO: "40oleg/nona" });
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(result.stdout);
  assert.equal(settings.releaseEnforcementFloor, "v0.34.0");
  assert.equal(settings.releaseEnforcementFloorConfigured, true);
  assert.equal(settings.releaseWorkflow, "release.yml");
  assert.deepEqual(settings.releaseIssueLabels, ["documentation", "complex"]);
  assert.deepEqual(settings.releaseRequiredAssets, [
    "nona-{version}-win32-x64.zip", "nona-{version}-linux-x64.tar.gz",
    "nona-{version}-darwin-x64.tar.gz", "nona-{version}-darwin-arm64.tar.gz",
    "nona-{version}-linux-arm64.tar.gz", "nona-{version}-win32-arm64.zip",
    "nona-{version}-freebsd-x64.tar.gz", "nona-{version}-openbsd-x64.tar.gz", "SHA256SUMS",
  ]);
});
