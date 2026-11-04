import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const work = resolve(tmpdir());
mkdirSync(work, { recursive: true });
const directory = mkdtempSync(join(work, "maintenance63-git-"));
process.env.NONA_REPO = "40oleg/workspace-fixture";
process.env.NONA_PROVIDER = "codex";
process.env.NONA_WORKDIR = directory;
const wtRoot = join(directory, "repos", "40oleg__workspace-fixture", "worktrees");
const ws = { dir: join(wtRoot, "issue-1"), branch: "nona/issue-1", base: "main", resumed: true };
let calls: string[][], changed: string, currentBranch: string, merging: boolean;
let reparsePath: string | undefined;
let reparseTarget: string | undefined;
let nonFileDestination: string | undefined;
let redirectedDestination: string | undefined;
let directoriesRead: string[];
// Windows may deny link creation. Simulate only the selected link/redirect metadata;
// unselected paths (including the real-symlink regression) use the actual filesystem.
mock.module("node:fs/promises", { namedExports: {
  ...filesystem,
  mkdir: filesystem.mkdir,
  realpath: async (path: string) => path === redirectedDestination
    ? join(directory, "preserve-outside.txt") : filesystem.realpath(path),
  readdir: async (path: string, options: { withFileTypes: true }) => {
    directoriesRead.push(path);
    return filesystem.readdir(path, options);
  },
  readlink: async (path: string) => path === reparsePath && reparseTarget !== undefined
    ? reparseTarget : filesystem.readlink(path),
  lstat: async (path: string) => {
    const stat = await filesystem.lstat(path);
    if (path === reparsePath) {
      stat.isSymbolicLink = () => true; stat.isFile = () => false; stat.isDirectory = () => false;
    }
    if (path === nonFileDestination) { stat.isFile = () => false; stat.isSymbolicLink = () => true; }
    return stat;
  },
} });
mock.module("node:child_process", { namedExports: {
  execFile: (_cmd: string, args: string[], _options: any, cb: any) => {
    assert.equal(args[0], "ls-files");
    const files: string[] = [];
    const walk = (p: string) => { for (const e of readdirSync(p, { withFileTypes: true })) {
      const child = join(p, e.name);
      if (e.isDirectory()) walk(child); else if (child.includes(`${sep}node_modules${sep}`)) files.push(child.slice(ws.dir.length + 1).split(sep).join("/"));
    } };
    if (args.includes("--ignored")) walk(ws.dir);
    cb(null, files.map(p => p + "\0").join(""), ""); return {};
  },
} });
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    assert.equal(command, "git"); calls.push(args);
    if (args.includes("MERGE_HEAD") && args.includes("--verify") && !merging) throw new Error("no merge in progress");
    if (args.includes("--abbrev-ref")) return currentBranch;
    if (args.includes("--git-path")) return join(ws.dir, "absent-merge");
    if (args[0] === "rev-parse") return "a".repeat(40);
    if (args[0] === "status") return changed;
    return "";
  },
} });
const git = await import("../src/git.js");
async function held(result: ReturnType<typeof git.removeWorkspace>, reason?: RegExp) {
  const value = await result; assert.equal(value.kind, "retained"); assert.equal(value.removalAttempted, false);
  if (reason) assert.match(value.reason, reason);
  return value;
}
const completionGuard = async () => {};
beforeEach(() => { calls = []; changed = ""; currentBranch = ws.branch; merging = false; reparsePath = undefined; reparseTarget = undefined; nonFileDestination = undefined; redirectedDestination = undefined; directoriesRead = []; });
after(() => {
  // Exact temporary target, under this worktree; refuse any reparse path before recursive removal.
  assert.ok(resolve(directory).startsWith(work + sep));
  assert.equal(realpathSync(directory).toLowerCase(), resolve(directory).toLowerCase());
  const check = (path: string) => {
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      assert.equal(lstatSync(child).isSymbolicLink(), false);
      if (entry.isDirectory()) check(child);
    }
  };
  check(directory); rmSync(directory, { recursive: true });
});

test("next attempt and restarted module both hold existing unpublished/unknown work before fetch or force-removal", async () => {
  mkdirSync(ws.dir, { recursive: true });
  writeFileSync(join(ws.dir, "unpublished.txt"), "must survive\n");
  await assert.rejects(git.createWorkspace(1, "main"), /retained or unknown.*explicitly preserve\/resume/);
  const moduleURL = "../src/git.js?restart-fixture";
  const restarted = await import(moduleURL);
  await assert.rejects(restarted.createWorkspace(1, "main"), /retained or unknown/);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(join(ws.dir, "unpublished.txt"), "utf8"), "must survive\n");
});

test("maintenance pushes check ownership after reattachment and use a nonforce push", async () => {
  currentBranch = "agent-branch";
  await git.push(ws, async () => { calls.push(["owned-guard"]); }, true);
  assert.deepEqual(calls.slice(-3), [["checkout", "-B", "nona/issue-1"], ["owned-guard"], ["push", "-u", "origin", "nona/issue-1"]]);
});

test("ownership loss at underlying push boundary never invokes git push", async () => {
  await assert.rejects(git.push(ws, async () => { throw new Error("ownership lost"); }, true), /ownership lost/);
  assert.ok(!calls.some(a => a[0] === "push"));
});

test("initial dispatch keeps its existing publication semantics", async () => {
  await git.push(ws);
  assert.deepEqual(calls.at(-1), ["push", "--force", "-u", "origin", "nona/issue-1"]);
});

test("cleanup rejects an escaped workspace target without invoking git remove", async () => {
  await held(git.removeWorkspace({ ...ws, dir: directory }), /exact intended target/);
  assert.deepEqual(calls, []);
});

test("postpublication edits or unexpected local commits are retained instead of force-removed", async () => {
  changed = "?? unpublished.txt";
  await held(git.removeWorkspace(ws, "a".repeat(40), completionGuard), /unpublished changes/);
  changed = "";
  await held(git.removeWorkspace(ws, "b".repeat(40), completionGuard), /unpublished changes/);
  assert.ok(!calls.some(a => a.includes("remove")));
});

test("verified publication supports normal cleanup at the exact safe target", async () => {
  const result = await git.removeWorkspace(ws, "a".repeat(40), completionGuard);
  assert.equal(result.kind, "unknown", result.reason); // no actual deletion: absence cannot be proved
  assert.equal(result.workspacePresent, true); assert.equal(result.receiptVerified, true);
  assert.ok(calls.some(a => a.join("|") === ["worktree", "remove", "--force", resolve(ws.dir)].join("|")));
});

test("cleanup accepts npm file-link leaves for maintenance and ordinary handle cleanup", async () => {
  const bin = join(ws.dir, "node_modules", ".bin");
  const compiler = join(ws.dir, "node_modules", "typescript", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(compiler, { recursive: true });
  const link = join(bin, "tsc");
  const destination = join(compiler, "tsc");
  writeFileSync(destination, "compiler fixture\n");
  // Always exercise the classification, including Windows without symlink privilege.
  writeFileSync(link, "file-link metadata fixture\n");
  reparsePath = link;
  reparseTarget = "../typescript/bin/tsc";
  try {
    let guarded = false;
    const result = await git.removeWorkspace(ws, "a".repeat(40), async () => { guarded = true; });
    assert.equal(result.kind, "unknown", result.reason);
    assert.equal(guarded, true);
    await held(git.removeWorkspace(ws)); // an unverified ordinary completion must retain.
    assert.equal(calls.filter(a => a[0] === "worktree" && a[1] === "remove").length, 1);
    assert.ok(!directoriesRead.includes(link), "a file symlink must never be traversed");
    assert.equal(readFileSync(destination, "utf8"), "compiler fixture\n");
  } finally { unlinkSync(link); }
});

test("cleanup accepts a real ordinary node_modules/.bin file symlink without traversal", async (t) => {
  const bin = join(ws.dir, "node_modules", ".bin");
  const compiler = join(ws.dir, "node_modules", "typescript", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(compiler, { recursive: true });
  const link = join(bin, "tsc");
  const destination = join(compiler, "tsc");
  writeFileSync(destination, "real compiler fixture\n");
  try { symlinkSync("../typescript/bin/tsc", link, "file"); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      t.skip(`actual Windows file-symlink creation denied: ${(error as NodeJS.ErrnoException).code}`);
      return;
    }
    throw error;
  }
  try {
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    await git.removeWorkspace(ws, "a".repeat(40), completionGuard);
    await held(git.removeWorkspace(ws));
    assert.equal(calls.filter(a => a[0] === "worktree" && a[1] === "remove").length, 1);
    assert.ok(!directoriesRead.includes(link));
    assert.equal(readFileSync(destination, "utf8"), "real compiler fixture\n");
  } finally { unlinkSync(link); }
});

for (const kind of ["directory", "absolute escape", "relative escape", "dangling", "link chain", "redirected destination", "unreadable"] as const) {
  test(`cleanup retains a workspace containing an unsafe symlink (${kind})`, async () => {
    const link = join(ws.dir, "node_modules", ".bin", "unsafe");
    const compiler = join(ws.dir, "node_modules", "typescript", "bin");
    mkdirSync(join(ws.dir, "node_modules", ".bin"), { recursive: true });
    mkdirSync(compiler, { recursive: true });
    writeFileSync(join(compiler, "tsc"), "compiler fixture\n");
    const outside = join(directory, "preserve-outside.txt");
    writeFileSync(outside, "external file must survive\n");
    writeFileSync(link, "link metadata fixture\n");
    reparsePath = link;
    reparseTarget = kind === "directory" ? "../typescript/bin"
      : kind === "absolute escape" ? outside
      : kind === "relative escape" ? "../../../../../../preserve-outside.txt"
      : kind === "dangling" ? "missing"
      : kind === "unreadable" ? undefined
      : "../typescript/bin/tsc";
    // A link destination must itself be a regular file, not another symlink.
    if (kind === "link chain") nonFileDestination = join(ws.dir, "node_modules", "typescript", "bin", "tsc");
    if (kind === "redirected destination") redirectedDestination = join(compiler, "tsc");
    try {
      await held(git.removeWorkspace(ws, "a".repeat(40)));
      await held(git.removeWorkspace(ws));
      assert.ok(!calls.some(a => a[0] === "worktree" && a[1] === "remove"));
      assert.ok(!directoriesRead.includes(link));
      assert.equal(readFileSync(outside, "utf8"), "external file must survive\n");
    } finally { unlinkSync(link); }
  });
}

test("base merge leaves the host commit until after the maintenance ownership guard", async () => {
  await git.mergeBaseInto(ws);
  const merge = calls.find(a => a.includes("merge"))!;
  assert.ok(merge.includes("--no-commit"));
  assert.ok(merge.includes("--no-ff"));
  calls = [];
  merging = true;
  assert.equal(await git.commitAll(ws, "guarded merge"), true, "identical merge trees still need the merge commit");
  assert.ok(calls.some(a => a.includes("commit")));
});

test("ordinary unchanged workspace does not create a commit", async () => {
  assert.equal(await git.commitAll(ws, "no changes"), false);
  assert.ok(!calls.some(a => a.includes("commit")));
});

test("host commit checks ownership after asynchronous staging, before invoking git commit", async () => {
  changed = "M fix.txt";
  await assert.rejects(git.commitAll(ws, "must not commit", async () => {
    assert.deepEqual(calls.at(-1), ["add", "-A"]);
    throw new Error("claim handed off during staging");
  }), /claim handed off/);
  assert.ok(!calls.some(a => a.includes("commit")));
});

test("cleanup guard runs after filesystem preflight and can retain a published workspace", async () => {
  await held(git.removeWorkspace(ws, "a".repeat(40), async () => { throw new Error("ownership changed before cleanup"); }), /ownership changed/);
  assert.ok(!calls.some(a => a.includes("remove")));
});

test("cleanup and future preparation reject a junction at the intended target", async () => {
  const target = join(directory, "junction-target");
  mkdirSync(target);
  const link = join(wtRoot, "issue-2");
  mkdirSync(link);
  reparsePath = link;
  await held(git.removeWorkspace({ ...ws, dir: link, branch: "nona/issue-2" }), /reparse\/redirected/);
  await assert.rejects(git.createWorkspace(2, "main"), /retained or unknown/);
  assert.deepEqual(calls, []);
});

test("cleanup rejects a junction inside the workspace before recursive removal", async () => {
  const target = join(directory, "contents-target");
  mkdirSync(target);
  writeFileSync(join(target, "preserve.txt"), "preserve external target");
  const link = join(ws.dir, "redirected");
  mkdirSync(link);
  reparsePath = link;
  reparseTarget = target;
  await held(git.removeWorkspace(ws, "a".repeat(40)), /containing a reparse\/redirected/);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(join(target, "preserve.txt"), "utf8"), "preserve external target");
});
