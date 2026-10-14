import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { sh } from "./sh.js";

const repoDir = join(config.workDir, "repo");
const wtRoot = join(config.workDir, "worktrees");

// Operations on the shared clone (fetch, worktree add/remove) must not overlap.
let lock: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.then(fn, fn);
  lock = next.catch(() => {});
  return next;
}

const git = (cwd: string, ...args: string[]) => sh("git", args, cwd);

export async function ensureClone(): Promise<void> {
  await mkdir(wtRoot, { recursive: true });
  if (!existsSync(join(repoDir, ".git"))) {
    await sh("gh", ["repo", "clone", config.repo, repoDir]);
  }
  // Let git push over HTTPS with the gh token.
  await sh("gh", ["auth", "setup-git"]).catch(() => {});
}

export interface Workspace {
  dir: string;
  branch: string;
  base: string;
}

export function createWorkspace(issueNumber: number, base: string): Promise<Workspace> {
  return serialized(async () => {
    const branch = `nona/issue-${issueNumber}`;
    const dir = join(wtRoot, `issue-${issueNumber}`);
    await git(repoDir, "fetch", "origin", "--prune");
    if (existsSync(dir)) {
      await git(repoDir, "worktree", "remove", "--force", dir).catch(() => rm(dir, { recursive: true, force: true }));
    }
    await git(repoDir, "worktree", "prune");
    await git(repoDir, "worktree", "add", "-B", branch, dir, `origin/${base}`);
    return { dir, branch, base };
  });
}

export function removeWorkspace(ws: Workspace): Promise<void> {
  return serialized(async () => {
    await git(repoDir, "worktree", "remove", "--force", ws.dir).catch(() => {});
    await git(repoDir, "worktree", "prune").catch(() => {});
  });
}

/** Commit anything the agent left uncommitted. Returns true if something was committed. */
export async function commitAll(ws: Workspace, message: string): Promise<boolean> {
  const status = await git(ws.dir, "status", "--porcelain");
  if (!status) return false;
  await git(ws.dir, "add", "-A");
  await git(ws.dir, "-c", "user.name=nona", "-c", "user.email=nona@users.noreply.github.com",
    "commit", "-m", message);
  return true;
}

/** Number of commits on the branch beyond base. */
export async function commitsAhead(ws: Workspace): Promise<number> {
  return Number(await git(ws.dir, "rev-list", "--count", `origin/${ws.base}..HEAD`));
}

/** Drop uncommitted changes (e.g. files a read-only reviewer produced while running tests). */
export async function discardChanges(ws: Workspace): Promise<void> {
  await git(ws.dir, "reset", "--hard", "HEAD");
  await git(ws.dir, "clean", "-fd");
}

export async function diffStat(ws: Workspace): Promise<string> {
  return git(ws.dir, "diff", "--stat", `origin/${ws.base}...HEAD`);
}

export async function push(ws: Workspace): Promise<void> {
  await git(ws.dir, "push", "--force-with-lease", "-u", "origin", ws.branch);
}
