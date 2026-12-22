import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { after, mock, test } from "node:test";

const tempRoot = realpathSync.native(tmpdir());
const directory = mkdtempSync(join(tempRoot, "nona-branch-"));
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
process.env.NONA_RESUME_LOCAL = JSON.stringify({ "47": unpublished, "48": base, "49": unpublished,
  "51": unpublished, "52": unpublished });
const calls: string[][] = [];
mock.module("../src/sh.ts", { namedExports: { sh: async (command: string, args: string[], cwd: string) => {
  assert.equal(command, "git"); calls.push(args);
  return run(cwd, ...args);
} } });
const { createWorkspace, removeWorkspace, mergeBaseInto, baseHead } = await import("../src/git.js");
function prepareRemote(branch: string): string {
  run(origin, "switch", "-qc", branch, "main");
  run(origin, "commit", "-q", "--allow-empty", "-m", "published issue work");
  const tip = run(origin, "rev-parse", "HEAD"); run(origin, "switch", "-q", "main");
  return tip;
}
after(() => {
  assert.ok(resolve(directory).startsWith(tempRoot + sep + "nona-branch-"));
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

test("a failed merge without unmerged paths is reported without launching conflict resolution", async () => {
  const ws = await createWorkspace(50, "main");
  const marker = run(ws.dir, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
  writeFileSync(marker, base + "\n");
  await assert.rejects(mergeBaseInto(ws), /merge/i);
});

test("the live branch lookup refuses a missing ref", async () => {
  assert.equal(await baseHead("main"), base);
  await assert.rejects(baseHead("nonexistent"), /missing|unavailable/i);
});

test("verified published maintenance worktree with ignored evidence is archived intact and the branch can be resumed", async () => {
  const branch = "nona/issue-46";
  const tip = prepareRemote(branch);
  const ws = await createWorkspace(46, "main");
  run(ws.dir, "config", "core.excludesFile", join(directory, "archive-ignore"));
  writeFileSync(join(directory, "archive-ignore"), "local-evidence\n");
  writeFileSync(join(ws.dir, "local-evidence"), "preserved bytes");
  assert.match(run(ws.dir, "status", "--short", "--ignored"), /!! local-evidence/);
  let saved: string | undefined;
  await assert.rejects(removeWorkspace(ws, tip, async () => { throw new Error("claim changed"); }, path => { saved = path; }), /claim changed/);
  assert.equal(saved, undefined);
  assert.equal(run(ws.dir, "rev-parse", "--abbrev-ref", "HEAD"), branch);
  await removeWorkspace(ws, tip, async () => {}, path => { saved = path; });
  assert.ok(saved);
  assert.equal(readFileSync(join(saved!, "local-evidence"), "utf8"), "preserved bytes");
  assert.equal(run(saved!, "rev-parse", "HEAD"), tip);
  assert.equal(run(saved!, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  const resumed = await createWorkspace(46, "main");
  assert.equal(run(resumed.dir, "rev-parse", "HEAD"), tip);
});

test("explicit recovery resumes the verified clean local branch without resetting or publishing it", async () => {
  const dir = join(repo, "worktrees", "issue-47");
  run(clone, "worktree", "add", "-b", "nona/issue-47", dir, unpublished);
  calls.length = 0;
  const resumed = await createWorkspace(47, "main");
  assert.equal(resumed.dir, dir);
  assert.equal(resumed.resumed, true);
  assert.equal(run(dir, "rev-parse", "HEAD"), unpublished);
  assert.ok(calls.every(args => !["push", "reset", "checkout"].includes(args[0])));
});

for (const archive of [false, true]) {
  test(`a local recovery approval expires only after verified ${archive ? "archival" : "removal"} of the published worktree`, async () => {
    const n = archive ? 52 : 51, branch = "nona/issue-" + n;
    const dir = join(repo, "worktrees", "issue-" + n);
    await assert.rejects(createWorkspace(n, "main"), /approved retained workspace is missing/i);
    run(clone, "worktree", "add", "-b", branch, dir, unpublished);
    const ws = await createWorkspace(n, "main");
    await assert.rejects(removeWorkspace(ws, unpublished, async () => { throw new Error("ownership changed"); }), /ownership changed/);
    assert.equal((await createWorkspace(n, "main")).dir, dir);
    run(dir, "commit", "-q", "--allow-empty", "-m", "verified implementation");
    const published = run(dir, "rev-parse", "HEAD");
    run(dir, "push", "-q", "origin", branch);
    let saved: string | undefined;
    if (archive) {
      run(dir, "config", "core.excludesFile", join(directory, "published-ignore"));
      writeFileSync(join(directory, "published-ignore"), "receipt.log\n");
      writeFileSync(join(dir, "receipt.log"), "evidence");
    }
    await removeWorkspace(ws, published, async () => {
      assert.equal(await baseHead(branch), published);
    }, path => { saved = path; });
    if (archive) assert.equal(readFileSync(join(saved!, "receipt.log"), "utf8"), "evidence");
    else assert.equal(saved, undefined);
    const repair = await createWorkspace(n, "main");
    assert.equal(run(repair.dir, "rev-parse", "HEAD"), published);
    await assert.rejects(createWorkspace(n, "main"), /retained or unknown/i);
  });
}

test("recovery rejects a wrong head or dirty workspace and preserves all local work", async () => {
  const wrong = join(repo, "worktrees", "issue-48");
  run(clone, "worktree", "add", "-b", "nona/issue-48", wrong, unpublished);
  await assert.rejects(createWorkspace(48, "main"), /identity or cleanliness changed/);
  assert.equal(run(wrong, "rev-parse", "HEAD"), unpublished);
  const dirty = join(repo, "worktrees", "issue-49");
  run(clone, "worktree", "add", "-b", "nona/issue-49", dirty, unpublished);
  writeFileSync(join(dirty, "unpublished.txt"), "preserve");
  await assert.rejects(createWorkspace(49, "main"), /identity or cleanliness changed/);
  assert.equal(readFileSync(join(dirty, "unpublished.txt"), "utf8"), "preserve");
});
