import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.NONA_REPO = "40oleg/conflict-fixture";
const { commitAll, hasConflicts, stageResolvedConflicts } = await import("../src/git.js");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "nona-git-conflicts-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(dir, "CHANGELOG.md"), "base\n");
  writeFileSync(join(dir, "obsolete.txt"), "remove after resolving\n");
  git("add", "-A");
  git("commit", "-m", "base");
  git("switch", "-c", "nona/issue-1");
  writeFileSync(join(dir, "CHANGELOG.md"), "branch entry\n");
  git("commit", "-am", "branch entry");
  git("switch", "main");
  writeFileSync(join(dir, "CHANGELOG.md"), "release entry\n");
  git("commit", "-am", "release entry");
  git("switch", "nona/issue-1");
  assert.throws(() => git("merge", "main"));
  assert.match(git("status", "--short"), /UU CHANGELOG.md/);
  const ws = { dir, branch: "nona/issue-1", base: "main", resumed: true };
  return { dir, git, ws, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("host stages marker-free merge resolutions and deletions left unindexed by the agent", async () => {
  const f = fixture();
  try {
    const resolved = "branch entry\nrelease entry\n";
    writeFileSync(join(f.dir, "CHANGELOG.md"), resolved);
    writeFileSync(join(f.dir, "new resolution.txt"), "resolved addition\n");
    rmSync(join(f.dir, "obsolete.txt"));
    assert.equal(await hasConflicts(f.ws), true, "editing content does not clear the unmerged index");
    await stageResolvedConflicts(f.ws);
    assert.equal(await hasConflicts(f.ws), false);
    assert.match(f.git("status", "--short"), /D\s+obsolete.txt/);
    assert.equal(await commitAll(f.ws, "merge release"), true);
    assert.equal(f.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
    assert.equal(readFileSync(join(f.dir, "CHANGELOG.md"), "utf8"), resolved);
    assert.equal(f.git("show", "HEAD:new resolution.txt"), "resolved addition");
    assert.equal(f.git("status", "--short"), "");
  } finally { f.cleanup(); }
});

test("host refuses unresolved conflict markers without changing the merge index or HEAD", async () => {
  const f = fixture();
  try {
    const before = f.git("ls-files", "--stage");
    const head = f.git("rev-parse", "HEAD");
    await assert.rejects(stageResolvedConflicts(f.ws), /leftover conflict marker/);
    assert.equal(f.git("ls-files", "--stage"), before);
    assert.equal(f.git("rev-parse", "HEAD"), head);
    assert.equal(await hasConflicts(f.ws), true);
  } finally { f.cleanup(); }
});

test("host refuses conflict markers already staged by an agent", async () => {
  const f = fixture();
  try {
    f.git("add", "CHANGELOG.md");
    const before = f.git("ls-files", "--stage");
    const head = f.git("rev-parse", "HEAD");
    await assert.rejects(stageResolvedConflicts(f.ws), /leftover conflict marker/);
    assert.equal(f.git("ls-files", "--stage"), before);
    assert.equal(f.git("rev-parse", "HEAD"), head);
  } finally { f.cleanup(); }
});

test("host refuses conflict markers in an untracked resolution file before changing the index", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, "CHANGELOG.md"), "branch entry\nrelease entry\n");
    writeFileSync(join(f.dir, "new-resolution.txt"), "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\n");
    const before = f.git("ls-files", "--stage");
    const head = f.git("rev-parse", "HEAD");
    await assert.rejects(stageResolvedConflicts(f.ws), /leftover conflict marker/);
    assert.equal(f.git("ls-files", "--stage"), before);
    assert.equal(f.git("rev-parse", "HEAD"), head);
    assert.equal(f.git("ls-files", "--others", "--exclude-standard"), "new-resolution.txt");
    assert.equal(await hasConflicts(f.ws), true);
  } finally { f.cleanup(); }
});

test("a valid untracked resolution with a leading space is checked by its exact path", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, "CHANGELOG.md"), "resolved\n");
    writeFileSync(join(f.dir, " new resolution.txt"), "extra\n");
    await stageResolvedConflicts(f.ws);
    assert.equal(f.git("show", ": new resolution.txt"), "extra");
  } finally { f.cleanup(); }
});

test("a host commit still captures a new file when Git hides untracked files", async () => {
  const f = fixture();
  try {
    f.git("merge", "--abort");
    f.git("config", "status.showUntrackedFiles", "no");
    writeFileSync(join(f.dir, "solution.ts"), "export const ok = true;\n");
    assert.equal(await commitAll(f.ws, "solution"), true);
    assert.equal(f.git("show", "HEAD:solution.ts"), "export const ok = true;");
  } finally { f.cleanup(); }
});
