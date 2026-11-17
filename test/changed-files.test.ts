import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.NONA_REPO = "40oleg/paths-fixture";
const { changedFiles } = await import("../src/git.js");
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
