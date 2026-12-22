import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";

process.env.NONA_REPO = "fixture/reattach";
process.env.NONA_PROVIDER = "codex";
const { reattach } = await import("../src/git.js");

for (const diverged of [false, true]) {
  test(`reattach ${diverged ? "retains divergent tips" : "fast-forwards safely"} and preserves index, working and ignored files`, async () => {
    const tempRoot = realpathSync.native(tmpdir());
    const dir = mkdtempSync(join(tempRoot, "nona-reattach-"));
    const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const branch = "nona/issue-42";
    try {
      run("init", "-q", "-b", branch);
      run("config", "user.name", "Fixture"); run("config", "user.email", "test@example.invalid");
      run("config", "commit.gpgsign", "false");
      writeFileSync(join(dir, ".gitignore"), "local.log\n"); run("add", ".gitignore"); run("commit", "-qm", "initial fixture");
      run("branch", "agent");
      if (diverged) run("commit", "-q", "--allow-empty", "-m", "unpublished harness work");
      const old = run("rev-parse", branch);
      run("switch", "-q", "agent");
      run("commit", "-q", "--allow-empty", "-m", "agent implementation");
      const result = run("rev-parse", "HEAD");
      writeFileSync(join(dir, "pending.txt"), "staged work"); run("add", "pending.txt");
      writeFileSync(join(dir, "pending.txt"), "unstaged work"); writeFileSync(join(dir, "local.log"), "ignored evidence");
      const index = run("write-tree"), state = run("status", "--porcelain", "--ignored");
      const ws = { dir, branch, base: "main", resumed: false };
      if (diverged) await assert.rejects(reattach(ws), /retain|fast.forward|unpublished/i);
      else await reattach(ws);
      assert.equal(run("rev-parse", "--abbrev-ref", "HEAD"), diverged ? "agent" : branch);
      assert.equal(run("rev-parse", branch), diverged ? old : result);
      assert.equal(run("rev-parse", "agent"), result);
      assert.equal(run("write-tree"), index);
      assert.equal(run("status", "--porcelain", "--ignored"), state);
      assert.equal(readFileSync(join(dir, "pending.txt"), "utf8"), "unstaged work");
      assert.equal(readFileSync(join(dir, "local.log"), "utf8"), "ignored evidence");
    } finally {
      assert.ok(resolve(dir).startsWith(tempRoot + sep + "nona-reattach-"));
      assert.equal(realpathSync(dir).toLowerCase(), resolve(dir).toLowerCase());
      assert.equal(lstatSync(dir).isSymbolicLink(), false);
      rmSync(dir, { recursive: true });
    }
  });
}
