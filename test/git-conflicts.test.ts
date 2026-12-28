import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.NONA_REPO = "40oleg/conflict-fixture";
process.env.NONA_WORK_AHEAD = "0";
const { commitAll, hasConflicts, resolveChangelogConflict, stageResolvedConflicts } = await import("../src/git.js");

function fixture(notes?: { base: string; local: string; incoming: string; other?: boolean; evidence?: string }) {
  // Windows runners can expose TEMP via an 8.3 alias. Use the canonical
  // checkout path so the resolver's realpath safeguard stays enabled.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "nona-git-conflicts-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "merge.conflictStyle", "merge");
  writeFileSync(join(dir, "CHANGELOG.md"), notes?.base ?? "base\n");
  writeFileSync(join(dir, "obsolete.txt"), "remove after resolving\n");
  git("add", "-A");
  git("commit", "-m", "base");
  git("switch", "-c", "nona/issue-1");
  writeFileSync(join(dir, "CHANGELOG.md"), notes?.local ?? "branch entry\n");
  if (notes?.other) writeFileSync(join(dir, "obsolete.txt"), "local\n");
  if (notes?.evidence) {
    writeFileSync(join(dir, "original[1].patch"), "local patch context \n");
    git("add", "--", "original[1].patch");
  }
  git("commit", "-am", "branch entry");
  git("switch", "main");
  if (notes?.evidence) {
    writeFileSync(join(dir, "hosted log.txt"), notes.evidence);
    git("add", "hosted log.txt");
  }
  writeFileSync(join(dir, "CHANGELOG.md"), notes?.incoming ?? "release entry\n");
  if (notes?.other) writeFileSync(join(dir, "obsolete.txt"), "incoming\n");
  git("commit", "-am", "release entry");
  git("switch", "nona/issue-1");
  git("update-ref", "refs/remotes/origin/main", "main");
  assert.throws(() => git("merge", "origin/main"));
  assert.match(git("status", "--short"), /UU CHANGELOG.md/);
  const ws = { dir, branch: "nona/issue-1", base: "main", resumed: true };
  return { dir, git, ws, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const header = "# Changelog\n\n## Unreleased\n\n";
const history = "- Existing (#12).\n\n## v0.39.0\n\n- Previous.\n";
const local = "- Local contribution\n  ([#777](https://github.com/nona-friends/nona/issues/777)).\n\n- Tests (#777).\n\n";
const incoming = "- Scheduling (#807).\n\n";
const notes = { base: header + history, local: header + local + history, incoming: header + incoming + history };

const evidence = "retained output   \n";
for (const mode of ["automatic", "manual"]) {
  test(`${mode} resolution preserves an unchanged incoming log with trailing spaces`, async () => {
    const f = fixture({ ...notes, evidence });
    try {
      assert.throws(() => f.git("diff", "--cached", "--check"), { stdout: /hosted log\.txt:1: trailing whitespace/ });
      if (mode === "automatic") assert.equal(await resolveChangelogConflict(f.ws), true);
      else {
        writeFileSync(join(f.dir, "CHANGELOG.md"), header + local + incoming + history);
        await stageResolvedConflicts(f.ws);
      }
      assert.equal(await hasConflicts(f.ws), false);
      assert.equal(f.git("rev-parse", ":hosted log.txt"), f.git("rev-parse", "main:hosted log.txt"));
      assert.equal(f.git("rev-parse", ":original[1].patch"), f.git("rev-parse", "HEAD:original[1].patch"));
      assert.equal(f.git("diff", "--cached", "--name-only", "main"), "CHANGELOG.md\noriginal[1].patch");
    } finally { f.cleanup(); }
  });
}

test("staged edits to incoming logs must still pass whitespace and conflict checks", async () => {
  const f = fixture({ ...notes, evidence });
  try {
    writeFileSync(join(f.dir, "CHANGELOG.md"), header + local + incoming + history);
    for (const [line, problem] of [["bad  ", /trailing whitespace/], ["<<<<<<< unresolved", /leftover conflict marker/]] as const) {
      writeFileSync(join(f.dir, "hosted log.txt"), evidence + line + "\n");
      f.git("add", "hosted log.txt");
      const before = f.git("ls-files", "--stage");
      await assert.rejects(stageResolvedConflicts(f.ws), problem);
      assert.equal(f.git("ls-files", "--stage"), before);
    }
  } finally { f.cleanup(); }
});

test("a new staged error in a PR archive remains visible alongside unchanged base evidence", async () => {
  const f = fixture({ ...notes, evidence });
  try {
    writeFileSync(join(f.dir, "CHANGELOG.md"), header + local + incoming + history);
    writeFileSync(join(f.dir, "original[1].patch"), "local patch context \n<<<<<<< accidental\n");
    f.git("--literal-pathspecs", "add", "--", "original[1].patch");
    await assert.rejects(stageResolvedConflicts(f.ws), /leftover conflict marker/);
    assert.equal(await hasConflicts(f.ws), true);
  } finally { f.cleanup(); }
});

test("a different merge source cannot exempt staged changes", async () => {
  const f = fixture({ ...notes, evidence });
  try {
    writeFileSync(join(f.dir, "CHANGELOG.md"), header + local + incoming + history);
    f.git("update-ref", "refs/remotes/origin/main", "HEAD");
    await assert.rejects(stageResolvedConflicts(f.ws), /Merge source differs/);
    assert.equal(await hasConflicts(f.ws), true);
  } finally { f.cleanup(); }
});

test("without a pending merge staged files are checked against HEAD", async () => {
  const f = fixture({ ...notes, evidence });
  try {
    f.git("merge", "--abort");
    f.git("checkout", "main", "--", "hosted log.txt");
    await assert.rejects(stageResolvedConflicts(f.ws), /trailing whitespace/);
  } finally { f.cleanup(); }
});

test("independent Unreleased bullets keep both contributions and all history", async () => {
  const f = fixture(notes);
  try {
    assert.equal(await resolveChangelogConflict(f.ws), true);
    assert.equal(await hasConflicts(f.ws), false);
    assert.equal(f.git("show", ":CHANGELOG.md"), (header + local + incoming + history).trim());
    assert.equal(f.git("rev-parse", "MERGE_HEAD"), f.git("rev-parse", "main"));
  } finally { f.cleanup(); }
});

test("ambiguous changelogs and mixed conflicts stay untouched for agent review", async () => {
  for (const change of [
    { other: true },
    { incoming: notes.incoming.replace("#807", "#777") },
    { local: notes.local.replace("Previous.", "Edited.") },
    { incoming: notes.incoming.replace("- Scheduling", "## Scheduling") },
    { incoming: notes.incoming.replace(" (#807)", "") },
    { edited: true },
    { untracked: true },
    { unrelated: true },
  ]) {
    const f = fixture({ ...notes, ...change });
    try {
      const file = join(f.dir, "CHANGELOG.md");
      if ("edited" in change) writeFileSync(file, readFileSync(file, "utf8") + "local work\n");
      if ("untracked" in change) writeFileSync(join(f.dir, "extra.txt"), "local work\n");
      if ("unrelated" in change) writeFileSync(join(f.dir, "obsolete.txt"), "local work\n");
      const before = readFileSync(file);
      assert.equal(await resolveChangelogConflict(f.ws), false);
      assert.deepEqual(readFileSync(file), before);
      assert.equal(await hasConflicts(f.ws), true);
    } finally { f.cleanup(); }
  }
});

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
