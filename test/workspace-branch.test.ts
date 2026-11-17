import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { after, mock, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "nona-branch-"));
Object.assign(process.env, { NONA_REPO: "fixture/branch", NONA_PROVIDER: "codex", NONA_WORKDIR: directory });
const repo = join(directory, "repos", "fixture__branch");
const clone = join(repo, "clone"), origin = join(directory, "origin");
const run = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args,
], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

mkdirSync(join(repo, "worktrees"), { recursive: true });
mkdirSync(origin);
run(origin, "init", "-q", "-b", "main"); run(origin, "commit", "-q", "--allow-empty", "-m", "published base fixture");
run(repo, "clone", "-q", origin, clone);
run(clone, "switch", "-qc", "private-fixture"); run(clone, "commit", "-q", "--allow-empty", "-m", "unpublished fixture");
run(clone, "switch", "-q", "main");
const base = run(clone, "rev-parse", "main"), unpublished = run(clone, "rev-parse", "private-fixture");
const calls: string[][] = [];
mock.module("../src/sh.ts", { namedExports: { sh: async (command: string, args: string[], cwd: string) => {
  assert.equal(command, "git"); calls.push(args);
  return run(cwd, ...args);
} } });
const { createWorkspace } = await import("../src/git.js");
function prepareRemote(branch: string): string {
  run(origin, "switch", "-qc", branch, "main");
  run(origin, "commit", "-q", "--allow-empty", "-m", "published issue work");
  const tip = run(origin, "rev-parse", "HEAD"); run(origin, "switch", "-q", "main");
  return tip;
}
after(() => {
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + "nona-branch-"));
  assert.equal(realpathSync(directory).toLowerCase(), resolve(directory).toLowerCase());
  rmSync(directory, { recursive: true });
});
for (const resumed of [false, true]) {
  test(`absent directory retains local commits before pruning or replacing them with the ${resumed ? "resumed" : "base"} target`, async () => {
    const n = resumed ? 43 : 42, branch = "nona/issue-" + n;
    if (resumed) prepareRemote(branch);
    run(clone, "branch", branch, unpublished); calls.length = 0;
    await assert.rejects(createWorkspace(n, "main"), /retain|unpublished/i);
    assert.equal(run(clone, "rev-parse", branch), unpublished);
    assert.ok(!calls.some(a => a.includes("--prune") || a.includes("prune") || a.includes("add")));
  });
}

test("reachable local work advances only by fast-forward to its published issue branch", async () => {
  const branch = "nona/issue-44", tip = prepareRemote(branch);
  run(clone, "branch", branch, base); calls.length = 0;
  const ws = await createWorkspace(44, "main");
  assert.equal(ws.resumed, true);
  assert.equal(run(ws.dir, "rev-parse", "HEAD"), tip);
  assert.equal(run(clone, "rev-parse", branch), tip);
  assert.ok(calls.some(a => a[0] === "merge" && a[1] === "--ff-only"));
});

test("an absent local branch starts at the verified base without a force reset", async () => {
  calls.length = 0;
  const ws = await createWorkspace(45, "main");
  assert.equal(ws.resumed, false);
  assert.equal(run(ws.dir, "rev-parse", "HEAD"), base);
  assert.ok(calls.some(a => a[0] === "worktree" && a.includes("-b")));
  assert.ok(calls.every(a => !a.includes("-B")));
});
