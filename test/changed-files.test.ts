import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.NONA_REPO = "40oleg/paths-fixture";
process.env.NONA_WORK_AHEAD = "0";
const { changedFiles, commitAll, stageResolvedConflicts } = await import("../src/git.js");
for (const cache of [
  ".npm-cache/node-compile-cache", ".npm-cache/node-compile", ".npm-cache/_cacache",
  ".npm-cache/node-cache", ".nona-tmp/node-cache",
]) {
  test(`automatic staging skips new files under ${cache} and preserves tracked changes`, () => checkCacheStaging(cache));
}

test("automatic staging tolerates ignored cache directories and ignored parents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nona-ignored-cache-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const ws = { dir, base: "main", branch: "main", resumed: false };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "fixture");
    git("config", "user.email", "fixture@example.test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(dir, ".gitignore"), "/.nona-tmp/\n");
    git("add", ".gitignore");
    git("commit", "-m", "base");
    writeFileSync(join(dir, ".git", "info", "exclude"), "/.npm-cache/_cacache/\n");
    for (const cache of [".npm-cache/_cacache", ".nona-tmp/node-cache", ".NPM-CACHE/NODE-COMPILE"]) {
      mkdirSync(join(dir, cache), { recursive: true });
      writeFileSync(join(dir, cache, "generated"), "<<<<<<< cache\n");
    }
    writeFileSync(join(dir, "source.ts"), "export {};\n");
    await stageResolvedConflicts(ws);
    assert.equal(git("diff", "--cached", "--name-only").trim(), "source.ts");
    writeFileSync(join(dir, "second.ts"), "export {};\n");
    assert.equal(await commitAll(ws, "source"), true);
    assert.equal(git("ls-files").trim(), ".gitignore\nsecond.ts\nsource.ts");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function checkCacheStaging(cache: string) {
  const dir = mkdtempSync(join(tmpdir(), "nona-cache-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const ws = { dir, base: "main", branch: "main", resumed: false };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "fixture");
    git("config", "user.email", "fixture@example.test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    mkdirSync(join(dir, cache, "v26"), { recursive: true });
    writeFileSync(join(dir, cache, "existing"), "old\n");
    writeFileSync(join(dir, cache, "obsolete"), "old\n");
    git("add", "-A");
    git("commit", "-m", "base");
    const generated = cache + "/v26/abc123";
    writeFileSync(join(dir, generated), "<<<<<<< generated\n");
    assert.equal(await commitAll(ws, "cache only"), false);
    writeFileSync(join(dir, cache, "existing"), "updated\n");
    rmSync(join(dir, cache, "obsolete"));
    const sibling = cache + "-fixture";
    mkdirSync(join(dir, sibling));
    writeFileSync(join(dir, sibling, "input"), "fixture\n");
    mkdirSync(join(dir, "fixtures", cache), { recursive: true });
    writeFileSync(join(dir, "fixtures", cache, "input"), "nested\n");
    writeFileSync(join(dir, "source.ts"), "export {};\n");
    await stageResolvedConflicts(ws);
    assert.deepEqual(git("diff", "--cached", "--name-only").trim().split("\n"),
      [sibling + "/input", cache + "/existing", cache + "/obsolete", "fixtures/" + cache + "/input", "source.ts"].sort());
    assert.equal(await commitAll(ws, "source"), true);
    assert.equal(git("ls-files", "--others").trim(), generated);
    git("add", "--", generated);
    await assert.rejects(commitAll(ws, "staged cache"), /compile cache files already staged/);
    assert.equal(git("diff", "--cached", "--name-only").trim(), generated);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("CI path discovery includes both sides of a rename and preserves exact Unicode and whitespace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nona-ci-paths-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=ci@example.test",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
  try {
    git("init", "-b", "main");
    mkdirSync(join(dir, "src", "runtime"), { recursive: true });
    writeFileSync(join(dir, "src", "runtime", "old.ts"), "existing runtime\n");
    git("add", "-A");
    git("commit", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("switch", "-c", "nona/issue-1");
    renameSync(join(dir, "src", "runtime", "old.ts"), join(dir, "renamed.ts"));
    writeFileSync(join(dir, " leading-Ω.ts"), "changed\n");
    git("add", "-A");
    git("commit", "-m", "rename");
    assert.deepEqual((await changedFiles({ dir, base: "main", branch: "nona/issue-1", resumed: false })).sort(),
      [" leading-Ω.ts", "renamed.ts", "src/runtime/old.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
