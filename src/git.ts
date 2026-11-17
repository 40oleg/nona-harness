import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { sh } from "./sh.js";

// One clone per target repo, so switching NONA_REPO never reuses another repo's checkout.
const repoRoot = join(config.workDir, "repos", config.repo.replace("/", "__"));
const repoDir = join(repoRoot, "clone");
const wtRoot = join(repoRoot, "worktrees");

// Operations on the shared clone (fetch, worktree add/remove) must not overlap.
let lock: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.then(fn, fn);
  lock = next.catch(() => {});
  return next;
}

const git = (cwd: string, ...args: string[]) => sh("git", args, cwd);
const execFileAsync = promisify(execFile);

export async function ensureClone(): Promise<void> {
  await mkdir(wtRoot, { recursive: true });
  if (!existsSync(join(repoDir, ".git"))) {
    await sh("gh", ["repo", "clone", config.repo, repoDir]);
  }
  // Guard: the clone must belong to NONA_REPO.
  const origin = (await git(repoDir, "remote", "get-url", "origin")).replace(/\.git$/, "").toLowerCase();
  if (!origin.endsWith("/" + config.repo.toLowerCase()) && !origin.endsWith(":" + config.repo.toLowerCase())) {
    throw new Error(`${repoDir} is a clone of ${origin}, not ${config.repo}. Delete that folder and restart.`);
  }
  // Let git push over HTTPS with the gh token.
  await sh("gh", ["auth", "setup-git"]).catch(() => {});
}

export interface Workspace {
  dir: string;
  branch: string;
  base: string;
  /** The branch already existed on origin with commits (an earlier, interrupted attempt). */
  resumed: boolean;
}

export function createWorkspace(issueNumber: number, base: string): Promise<Workspace> {
  return serialized(async () => {
    const branch = `nona/issue-${issueNumber}`;
    const dir = join(wtRoot, `issue-${issueNumber}`);
    // Existing work may include unpublished commits, a merge index or untracked files.
    // Absence of a marker is not permission to discard it, including after a restart.
    const existing = await lstat(dir).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (existing) throw new Error(`Workspace retained or unknown; coordinator must explicitly preserve/resume it: ${dir}`);
    await git(repoDir, "fetch", "--no-prune", "origin");
    // A deleted remote branch can still have a tracking ref. Select a real origin
    // commit and prove the local branch is expendable before pruning worktree metadata.
    const baseRef = `refs/heads/${base}`, branchRef = `refs/heads/${branch}`;
    const listing = await git(repoDir, "ls-remote", "--heads", "origin", baseRef, branchRef);
    const heads = new Map<string, string>();
    for (const row of listing.split(/\r?\n/)) {
      const [sha, ref] = row.split("\t");
      if (!/^[\da-f]{40}$/i.test(sha) || ![baseRef, branchRef].includes(ref) || heads.has(ref))
        throw new Error("Unexpected origin branch metadata during workspace preparation");
      heads.set(ref, sha);
    }
    const baseSha = heads.get(baseRef), remote = heads.get(branchRef);
    if (!baseSha || await git(repoDir, "rev-parse", "--verify", `refs/remotes/origin/${base}`) !== baseSha)
      throw new Error("Origin base changed or is unavailable during workspace preparation");
    const count = remote ? await git(repoDir, "rev-list", "--count", `${baseSha}..${remote}`) : "0";
    if (!/^\d+$/.test(count)) throw new Error("Unknown remote commit count during workspace preparation");
    const resumed = count !== "0", target = resumed ? remote! : baseSha;
    const local = await git(repoDir, "for-each-ref", "--format=%(refname) %(objectname)", branchRef);
    if (local) {
      const [ref, tip] = local.split(" ");
      if (ref !== branchRef || !/^[\da-f]{40}$/i.test(tip) || local !== ref + " " + tip)
        throw new Error(`Local branch metadata uncertain; retained: ${branch}`);
      await git(repoDir, "merge-base", "--is-ancestor", tip, target).catch(() => {
        throw new Error(`Local branch may contain unpublished commits; retained: ${branch} at ${tip}`);
      });
    }
    await git(repoDir, "worktree", "prune");
    if (local) {
      await git(repoDir, "worktree", "add", dir, branch);
      await git(dir, "merge", "--ff-only", target);
    } else {
      await git(repoDir, "worktree", "add", "-b", branch, dir, target);
    }
    if (await git(dir, "rev-parse", "HEAD") !== target) throw new Error(`Workspace tip changed during preparation; retained: ${dir}`);
    return { dir, branch, base, resumed };
  });
}

export async function workspaceClean(ws: Workspace, includeIgnored = false): Promise<boolean> {
  const status = await git(ws.dir, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", ...(includeIgnored ? ["--ignored"] : []));
  return status === "";
}

export function removeWorkspace(ws: Workspace, publishedHead?: string, beforeRemove?: () => Promise<void>): Promise<void> {
  return serialized(async () => {
    const target = resolve(ws.dir);
    if (!/^nona\/issue-[1-9]\d*$/.test(ws.branch) || target !== resolve(wtRoot, ws.branch.replace("nona/", "")))
      throw new Error(`Refusing workspace removal outside its exact intended target: ${target}`);
    // Check every existing ancestor: Windows junctions are symbolic links to Node.
    for (let path = target; ; path = dirname(path)) {
      if ((await lstat(path)).isSymbolicLink() || (await realpath(path)).toLowerCase() !== path.toLowerCase())
        throw new Error(`Refusing workspace removal through a reparse/redirected path: ${path}`);
      if (dirname(path) === path) break;
    }
    // An ignored dependency tree or local evidence already prevents removal.
    // Let Git summarize whole directories before walking and checking every path.
    if (publishedHead && await git(target, "status", "--porcelain", "--untracked-files=normal", "--ignored", "--ignore-submodules=none"))
      throw new Error(`Workspace has unpublished changes; retained: ${target}`);
    const checkContents = async (path: string): Promise<void> => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if ((await lstat(child)).isSymbolicLink()) {
          const destination = resolve(dirname(child), await readlink(child));
          const within = relative(target, destination);
          // npm's .bin links are file leaves. Git removes these with lstat/unlink,
          // not recursive traversal; only admit a direct, internal regular file.
          if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) ||
              !(await lstat(destination)).isFile() ||
              (await realpath(destination)) !== destination)
            throw new Error(`Refusing workspace removal containing a reparse/redirected path: ${child}`);
          continue;
        }
        if ((await realpath(child)).toLowerCase() !== child.toLowerCase())
          throw new Error(`Refusing workspace removal containing a reparse/redirected path: ${child}`);
        if (entry.isDirectory()) await checkContents(child);
      }
    };
    await checkContents(target);
    await beforeRemove?.();
    if (!publishedHead || await workspaceHead(ws) !== publishedHead || !await workspaceClean(ws, true))
      throw new Error(`Workspace has unpublished changes; retained: ${target}`);
    await git(repoDir, "worktree", "remove", target);
    await git(repoDir, "worktree", "prune").catch(() => {});
  });
}

/**
 * Agents sometimes switch to a branch of their own (e.g. following the target repo's branch naming)
 * and commit there. Point the harness branch at the current HEAD and check it out again, keeping
 * the working tree, so the commits are not lost when the harness pushes its own branch.
 */
export async function reattach(ws: Workspace): Promise<void> {
  if (await git(ws.dir, "rev-parse", "--abbrev-ref", "HEAD") === ws.branch) return;
  const head = await workspaceHead(ws);
  const ref = `refs/heads/${ws.branch}`;
  // A local non-forcing fetch checks the ref update under Git's own locks. It
  // also refuses to advance another worktree's checked-out branch. The index
  // and working files stay on the agent branch until both tips match.
  await git(ws.dir, "fetch", "--no-prune", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", ".", `${head}:${ref}`)
    .catch(error => { throw new Error(`Cannot fast-forward ${ws.branch}; both branches retained: ${error.message}`); });
  if (await workspaceHead(ws) !== head || await git(ws.dir, "rev-parse", "--verify", ref) !== head)
    throw new Error(`Branch changed during reattachment; workspace retained: ${ws.dir}`);
  await git(ws.dir, "checkout", "--no-overwrite-ignore", ws.branch);
}

/** Commit anything the agent left uncommitted. Returns true if something was committed. */
export async function commitAll(ws: Workspace, message: string, beforeCommit?: () => Promise<void>): Promise<boolean> {
  await reattach(ws);
  const status = await git(ws.dir, "status", "--porcelain");
  const merging = !status && await git(ws.dir, "rev-parse", "--verify", "--quiet", "MERGE_HEAD").then(() => true, () => false);
  if (!status && !merging) return false;
  await git(ws.dir, "add", "-A");
  await beforeCommit?.();
  await git(ws.dir, "-c", "user.name=nona", "-c", "user.email=nona@users.noreply.github.com",
    "commit", "-m", message);
  return true;
}

/** Number of commits on the branch beyond base. */
export async function commitsAhead(ws: Workspace): Promise<number> {
  await reattach(ws);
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

/** Paths the branch changes relative to base. */
export async function changedFiles(ws: Workspace): Promise<string[]> {
  // Report both sides of moves. NUL-terminated raw stdout preserves quoted and whitespace-leading names.
  const { stdout } = await execFileAsync("git", ["diff", "--no-renames", "--name-only", "-z", `origin/${ws.base}...HEAD`, "--"],
    { cwd: ws.dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 3 * 60_000, windowsHide: true });
  return stdout.split("\0").filter(Boolean);
}

/** One line per commit + diffstat of what the branch already has on top of base. */
export async function priorWork(ws: Workspace): Promise<string> {
  const logs = await git(ws.dir, "log", "--format=%h %ad %s", "--date=format:%Y-%m-%d %H:%M", `origin/${ws.base}..HEAD`);
  return `${logs}\n\n${await diffStat(ws)}`;
}

/** Push progress so a crashed run can be resumed elsewhere. No-op when there is nothing to push. */
export async function pushProgress(ws: Workspace, beforePush?: () => Promise<void>): Promise<void> {
  if ((await commitsAhead(ws)) > 0) await push(ws, beforePush);
}

export async function push(ws: Workspace, beforePush?: () => Promise<void>, expectedHead?: string): Promise<void> {
  await reattach(ws);
  await beforePush?.();
  if (expectedHead !== undefined && !/^[a-f\d]{40}$/i.test(expectedHead)) throw new Error("Invalid expected push head");
  await git(ws.dir, "push", "-u", "origin", `${expectedHead ?? "HEAD"}:refs/heads/${ws.branch}`);
}

export async function workspaceHead(ws: Workspace): Promise<string> {
  const sha = await git(ws.dir, "rev-parse", "HEAD");
  if (!/^[a-f\d]{40}$/i.test(sha)) throw new Error("Invalid workspace head");
  return sha;
}

/** Merge origin/base into the branch. Returns false (leaving the conflicts in place) on conflict. */
export async function mergeBaseInto(ws: Workspace): Promise<boolean> {
  await git(ws.dir, "fetch", "origin", ws.base);
  try {
    await git(ws.dir, "-c", "user.name=nona", "-c", "user.email=nona@users.noreply.github.com",
      "merge", "--no-commit", "--no-ff", `origin/${ws.base}`);
    return true;
  } catch {
    return false;
  }
}

/** Agents resolve file contents; the host owns the linked worktree's Git index. */
export async function stageResolvedConflicts(ws: Workspace): Promise<void> {
  // Never turn leftover conflict markers into ordinary staged content. Check both
  // views in case the agent could stage some files but not the complete merge.
  await git(ws.dir, "diff", "--check");
  await git(ws.dir, "diff", "--cached", "--check");
  // Neither diff view includes new files. Preflight each before touching the
  // real index; Git recognizes /dev/null on Windows as well as POSIX hosts.
  const untracked = (await git(ws.dir, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean);
  for (const path of untracked) {
    try {
      await execFileAsync("git", ["diff", "--no-index", "--check", "--", "/dev/null", path], { cwd: ws.dir });
    } catch (error: any) {
      // --no-index returns 1 for an ordinary addition even with --check. Only
      // that exact status without diagnostics is safe; marker/errors stay fatal.
      if (error.code !== 1 || error.stdout?.trim() || error.stderr?.trim()) {
        throw new Error(String(error.stderr || error.stdout || error.message).trim());
      }
    }
  }
  await git(ws.dir, "add", "-A");
}

export async function hasConflicts(ws: Workspace): Promise<boolean> {
  const out = await git(ws.dir, "diff", "--name-only", "--diff-filter=U");
  return out.trim().length > 0;
}

export async function remoteTagExists(tag: string): Promise<boolean> {
  const out = await git(repoDir, "ls-remote", "--tags", "origin", `refs/tags/${tag}`);
  return out.trim().length > 0;
}

/** Create an annotated tag on `sha` and push it (this is what triggers tag-based release workflows). */
export function tagAndPush(tag: string, sha: string, message: string, base: string): Promise<void> {
  return serialized(async () => {
    if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f\d]{40}$/i.test(sha)) throw new Error("Invalid release tag or commit SHA");
    await git(repoDir, "fetch", "origin");
    await git(repoDir, "merge-base", "--is-ancestor", sha, `refs/remotes/origin/${base}`);
    if (await git(repoDir, "tag", "--list", tag)) {
      const ref = `refs/tags/${tag}`;
      if (await git(repoDir, "cat-file", "-t", ref) !== "tag" || await git(repoDir, "rev-parse", `${ref}^{commit}`) !== sha)
        throw new Error(`Existing local release tag ${tag} does not match the verified annotated tag target ${sha}`);
    } else {
      await git(repoDir, "-c", "user.name=nona", "-c", "user.email=nona@users.noreply.github.com",
        "tag", "-a", tag, sha, "-m", message);
    }
    await git(repoDir, "push", "origin", `refs/tags/${tag}`);
  });
}

/** Current commit of origin/<base>. */
export async function baseHead(base: string): Promise<string> {
  const out = await sh("git", ["ls-remote", "origin", `refs/heads/${base}`], repoDir, 3 * 60_000);
  return out.split(/\s+/)[0];
}
