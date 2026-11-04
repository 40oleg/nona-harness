import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { sh } from "./sh.js";
import { archiveLimits, evidenceReceipt, type CleanupOutcome } from "./workspace-evidence.js";
export type { CleanupOutcome } from "./workspace-evidence.js";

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
  /** Cleanup observation only; does not establish ordinary claim ownership. */
  cleanupEvidence?: { jobOutcome: string; completion?: unknown };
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
    await git(repoDir, "fetch", "origin", "--prune");
    await git(repoDir, "worktree", "prune");
    // Continue from work an interrupted run already pushed, if any.
    const remote = `origin/${branch}`;
    const hasRemote = await git(repoDir, "rev-parse", "--verify", "--quiet", remote).then(() => true, () => false);
    const ahead = hasRemote ? Number(await git(repoDir, "rev-list", "--count", `origin/${base}..${remote}`)) : 0;
    await git(repoDir, "worktree", "add", "-B", branch, dir, ahead > 0 ? remote : `origin/${base}`);
    return { dir, branch, base, resumed: ahead > 0 };
  });
}

/** Preserve exact NUL-delimited names: sh().trim() would corrupt a leading name. */
function rawFiles(ws: Workspace, ignored: boolean): Promise<string[]> {
  return new Promise((done, reject) => {
    execFile("git", ["ls-files", "--others", ...(ignored ? ["--ignored"] : []), "--exclude-standard", "-z"],
      { cwd: ws.dir, encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 60000, killSignal: "SIGKILL" },
      (error, stdout) => {
        if (error) { reject(error); return; }
        const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
        const names = bytes.toString("utf8");
        if (!Buffer.from(names, "utf8").equals(bytes)) { reject(new Error("Unsupported raw filename encoding; original workspace retained")); return; }
        if (names && !names.endsWith("\0")) { reject(new Error("Incomplete raw evidence inventory")); return; }
        done(names ? names.slice(0, -1).split("\0") : []);
      });
  });
}

export function removeWorkspace(ws: Workspace, publishedHead?: string, beforeRemove?: () => Promise<void>): Promise<CleanupOutcome> {
  return serialized(async () => {
    const target = resolve(ws.dir);
    const began = Date.now();
    const checkBudget = () => { if (Date.now() - began >= archiveLimits.ms) throw new Error("Workspace cleanup observation time limit exceeded"); };
    const result: CleanupOutcome = { kind: "retained", reason: "cleanup not verified", requestedPath: target,
      removalAttempted: false, receiptVerified: false };
    let evidence: Awaited<ReturnType<typeof evidenceReceipt>> | undefined;
    const observe = async () => {
      result.workspacePresent = await lstat(target).then(() => true, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? false : undefined);
    };
    try {
      if (!/^nona\/issue-[1-9]\d*$/.test(ws.branch) || target !== resolve(wtRoot, ws.branch.replace("nona/", "")))
        throw new Error(`Refusing workspace removal outside its exact intended target: ${target}`);
      const preflight = async () => {
        checkBudget();
        // Check every existing ancestor: Windows junctions are symbolic links to Node.
        for (let path = target; ; path = dirname(path)) {
          if ((await lstat(path)).isSymbolicLink() || (await realpath(path)).toLowerCase() !== path.toLowerCase())
            throw new Error(`Refusing workspace removal through a reparse/redirected path: ${path}`);
          if (dirname(path) === path) break;
        }
        const checkContents = async (path: string): Promise<void> => {
          for (const entry of await readdir(path, { withFileTypes: true })) {
            checkBudget();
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
      };
      await preflight();
      result.verifiedPath = target;
      await observe();
      const publication = () => ({ head: publishedHead, branch: ws.branch, base: ws.base, completion: ws.cleanupEvidence?.completion });
      evidence = await evidenceReceipt({ workspace: target, repositoryRoot: repoRoot, repository: config.repo,
        issue: Number(ws.branch.slice("nona/issue-".length)), jobOutcome: ws.cleanupEvidence?.jobOutcome ?? (publishedHead ? "published" : "unpublished-or-failed"),
        publication: publication() });
      result.receiptPath = evidence.receiptPath;
      await evidence.record(result);
      result.receiptVerified = true;
      if (!publishedHead || !beforeRemove) throw new Error("No verified published completion guard; original workspace retained");
      const inventory = async () => {
        const untracked = await rawFiles(ws, false);
        if (untracked.some(p => !p.startsWith("work/"))) throw new Error("Workspace has unpublished untracked product files");
        return [...new Set([...await rawFiles(ws, true), ...untracked])].sort();
      };
      const clean = async () => {
        if (await workspaceHead(ws) !== publishedHead || await git(ws.dir, "rev-parse", "--abbrev-ref", "HEAD") !== ws.branch ||
            await git(ws.dir, "status", "--porcelain", "--untracked-files=no")) throw new Error("Workspace has unpublished changes or wrong branch/head");
        const mergePath = await git(ws.dir, "rev-parse", "--git-path", "MERGE_HEAD");
        if (!mergePath) throw new Error("Unknown workspace merge metadata");
        const merging = await lstat(resolve(ws.dir, mergePath)).then(() => true, (e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e; return false;
        });
        if (merging) throw new Error("Workspace has a merge in progress");
      };
      await beforeRemove(); await clean();
      await evidence.archive(await inventory());
      result.archivePath = evidence.archivePath;
      result.reason = "archive bytes, manifest and receipt verified before removal";
      await evidence.record(result, publication());
      await evidence.record({ ...result, kind: "unknown", reason: "destructive removal dispatch pending" }, publication());
      // Complete expensive archive/source hashing before the last caller/clean checks.
      await evidence.verifySource(await inventory());
      await beforeRemove(); await clean(); await preflight();
      await evidence.verifyBoundary(await inventory()); evidence.checkTime(); checkBudget();
      result.removalAttempted = true;
      // Await execFile settlement, including timeout/kill acknowledgement. No racing
      // timeout Promise, destructive retry, or premature release of the shared slot.
      await git(repoDir, "worktree", "remove", "--force", target);
      await observe();
      if (result.workspacePresent !== false) throw new Error("Removal returned without confirmed workspace absence");
      result.kind = "removed"; result.reason = "verified archive and confirmed workspace absence";
      await git(repoDir, "worktree", "prune").catch((e: Error) => { result.reason += `; prune warning: ${e.message}`; });
    } catch (error) {
      result.kind = result.removalAttempted ? "unknown" : "retained";
      result.reason = String((error as Error)?.message ?? error);
      if (evidence && !evidence.archiveVerified) result.archivePath = undefined;
      await observe();
    }
    if (evidence) {
      try {
        await evidence.record(result, { head: publishedHead, branch: ws.branch, base: ws.base, completion: ws.cleanupEvidence?.completion });
        result.receiptVerified = true;
      }
      catch (error) { result.receiptVerified = false; result.reason += `; receipt update unverified: ${String((error as Error).message)}`; }
    }
    return result;
  });
}

/**
 * Agents sometimes switch to a branch of their own (e.g. following the target repo's branch naming)
 * and commit there. Point the harness branch at the current HEAD and check it out again, keeping
 * the working tree, so the commits are not lost when the harness pushes its own branch.
 */
export async function reattach(ws: Workspace): Promise<void> {
  const current = (await git(ws.dir, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "")).trim();
  if (current !== ws.branch) await git(ws.dir, "checkout", "-B", ws.branch);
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
  return (await git(ws.dir, "diff", "--name-only", `origin/${ws.base}...HEAD`)).split(/\r?\n/).filter(Boolean);
}

/** One line per commit + diffstat of what the branch already has on top of base. */
export async function priorWork(ws: Workspace): Promise<string> {
  const logs = await git(ws.dir, "log", "--format=%h %ad %s", "--date=format:%Y-%m-%d %H:%M", `origin/${ws.base}..HEAD`);
  return `${logs}\n\n${await diffStat(ws)}`;
}

/** Throw away the branch's commits and start again from base. */
export async function resetToBase(ws: Workspace): Promise<void> {
  await git(ws.dir, "reset", "--hard", `origin/${ws.base}`);
  await git(ws.dir, "clean", "-fd");
}

/** Push progress so a crashed run can be resumed elsewhere. No-op when there is nothing to push. */
export async function pushProgress(ws: Workspace): Promise<void> {
  if ((await commitsAhead(ws)) > 0) await push(ws);
  else await git(ws.dir, "push", "--force", "origin", `:${ws.branch}`).catch(() => {}); // reset to base → drop stale remote branch
}

export async function push(ws: Workspace, beforePush?: () => Promise<void>, fastForwardOnly = false): Promise<void> {
  await reattach(ws);
  await beforePush?.();
  await git(ws.dir, "push", ...(fastForwardOnly ? [] : ["--force"]), "-u", "origin", ws.branch);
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
export function tagAndPush(tag: string, sha: string, message: string): Promise<void> {
  return serialized(async () => {
    await git(repoDir, "fetch", "origin");
    await git(repoDir, "-c", "user.name=nona", "-c", "user.email=nona@users.noreply.github.com",
      "tag", "-a", tag, sha, "-m", message);
    await git(repoDir, "push", "origin", `refs/tags/${tag}`);
  });
}

/** Current commit of origin/<base>. */
export async function baseHead(base: string): Promise<string> {
  const out = await sh("git", ["ls-remote", "origin", `refs/heads/${base}`], repoDir, 3 * 60_000);
  return out.split(/\s+/)[0];
}
