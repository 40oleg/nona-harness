import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { assertWorkDirectory, config } from "./config.js";
import { isNonaRepository, repositoryStorageKey } from "../scripts/repository-target.mjs";
import { sh } from "./sh.js";
import { retryRead } from "./read-retry.js";

// One clone per target repository; a rename keeps its existing checkout and worktrees.
const repoRoot = join(config.workDir, "repos", repositoryStorageKey(config.repo));
const repoDir = join(repoRoot, "clone");
const wtRoot = join(repoRoot, "worktrees");
// An exact local recovery approval belongs to one retained checkout. Keep
// requiring it until that checkout has been successfully retired under lock.
const pendingResumes = new Map(Object.entries(config.resumeLocal ?? {}));

// Operations on the shared clone (fetch, worktree add/remove) must not overlap.
let lock: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.then(fn, fn);
  lock = next.catch(() => {});
  return next;
}

const git = (cwd: string, ...args: string[]) => sh("git", args, cwd);
const execFileAsync = promisify(execFile);

/** Check parents first, before looking up or creating anything beneath a link. */
async function checkWorkspacePaths(target?: string): Promise<void> {
  assertWorkDirectory(config.workDir);
  const paths = [join(config.workDir, "repos"), repoRoot, repoDir, wtRoot];
  if (target) paths.push(target);
  for (const path of paths) {
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!entry) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink() || relative(path, await realpath(path)) !== "")
      throw new Error(`Refusing workspace operation through a reparse/redirected path: ${path}`);
  }
}

export async function ensureClone(): Promise<void> {
  await checkWorkspacePaths();
  await mkdir(wtRoot, { recursive: true });
  if (!existsSync(join(repoDir, ".git"))) {
    await sh("gh", ["repo", "clone", config.repo, repoDir]);
  }
  // Guard: the clone must belong to NONA_REPO.
  const origin = (await git(repoDir, "remote", "get-url", "origin")).replace(/\.git\/?$/, "").toLowerCase();
  const legacy = isNonaRepository(config.repo) && /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)40oleg\/nona$/.test(origin);
  if (!legacy && !origin.endsWith("/" + config.repo.toLowerCase()) && !origin.endsWith(":" + config.repo.toLowerCase())) {
    throw new Error(`Unexpected origin for ${config.repo}. Inspect the retained clone at ${repoDir}.`);
  }
  // Let git push over HTTPS with the gh token.
  await sh("gh", ["auth", "setup-git"]).catch(() => {});
}

export interface Workspace {
  dir: string;
  branch: string;
  base: string;
  /** The branch contains verified work from an earlier attempt. */
  resumed: boolean;
}

/** Read-only scheduling hint. Repeat inside the clone lock before preparing work. */
export async function assertWorkspaceAvailable(issueNumber: number): Promise<string> {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error("Invalid workspace issue number");
  await checkWorkspacePaths();
  const dir = join(wtRoot, `issue-${issueNumber}`);
  const existing = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const approvedHead = pendingResumes.get(String(issueNumber));
  if (approvedHead) {
    if (!existing) throw new Error("Approved retained workspace is missing: " + dir);
    await checkWorkspacePaths(dir);
  }
  if (existing && !approvedHead) throw new Error(`Workspace retained or unknown; coordinator must explicitly preserve/resume it: ${dir}`);
  return dir;
}

export function createWorkspace(issueNumber: number, base: string): Promise<Workspace> {
  return serialized(async () => {
    const branch = `nona/issue-${issueNumber}`;
    const dir = await assertWorkspaceAvailable(issueNumber);
    const approvedHead = pendingResumes.get(String(issueNumber));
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
    if (approvedHead) {
      // Never alter a retained directory during recovery. The prior operator
      // approval names its exact head; the new issue claim is acquired later.
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error(`Retained workspace is a redirected or non-directory path: ${dir}`);
      const common = await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
      if (await realpath(common) !== await realpath(join(repoDir, ".git")) ||
          await git(dir, "rev-parse", "--abbrev-ref", "HEAD") !== branch ||
          await git(dir, "rev-parse", "HEAD") !== approvedHead ||
          await git(repoDir, "rev-parse", "--verify", branchRef) !== approvedHead ||
          await git(dir, "status", "--porcelain", "--untracked-files=all"))
        throw new Error(`Approved retained workspace identity or cleanliness changed: ${dir}`);
      for (const operation of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"]) {
        const marker = await git(dir, "rev-parse", "--path-format=absolute", "--git-path", operation);
        if (existsSync(marker)) throw new Error(`Retained workspace has an unfinished Git operation: ${dir}`);
      }
      if (remote) await git(dir, "merge-base", "--is-ancestor", remote, approvedHead);
      return { dir, branch, base, resumed: true };
    }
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
    await assertWorkspaceAvailable(issueNumber);
    await git(repoDir, "worktree", "prune");
    if (local) {
      await git(repoDir, "worktree", "add", dir, branch);
      await git(dir, "merge", "--ff-only", target);
    } else {
      await git(repoDir, "worktree", "add", "-b", branch, dir, target);
    }
    await checkWorkspacePaths(dir);
    if (await git(dir, "rev-parse", "HEAD") !== target) throw new Error(`Workspace tip changed during preparation; retained: ${dir}`);
    return { dir, branch, base, resumed };
  });
}

export async function workspaceClean(ws: Workspace, includeIgnored = false): Promise<boolean> {
  const status = await git(ws.dir, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", ...(includeIgnored ? ["--ignored"] : []));
  return status === "";
}

export function removeWorkspace(ws: Workspace, publishedHead?: string, beforeRemove?: () => Promise<void>,
  onArchived?: (path: string) => void): Promise<void> {
  return serialized(async () => {
    const target = resolve(ws.dir);
    if (!/^nona\/issue-[1-9]\d*$/.test(ws.branch) || target !== resolve(wtRoot, ws.branch.replace("nona/", "")))
      throw new Error(`Refusing workspace removal outside its exact intended target: ${target}`);
    await checkWorkspacePaths(target);
    // An ignored dependency tree or local evidence already prevents removal.
    // Let Git summarize whole directories before walking and checking every path.
    if (publishedHead && await git(target, "status", "--porcelain", "--untracked-files=normal", "--ignored", "--ignore-submodules=none")) {
      // A successful maintenance claim can leave generated files, dependency
      // caches or local test evidence. Preserve the complete worktree and free
      // its original path only when normal tracked/untracked state is clean.
      if (!onArchived || !beforeRemove || !await workspaceClean(ws))
        throw new Error(`Workspace has unpublished changes; retained: ${target}`);
      const archiveRoot = resolve(repoRoot, "retained-worktrees");
      assertWorkDirectory(archiveRoot);
      await mkdir(archiveRoot, { recursive: true });
      if ((await lstat(archiveRoot)).isSymbolicLink() || (await realpath(archiveRoot)).toLowerCase() !== archiveRoot.toLowerCase())
        throw new Error(`Refusing redirected archive directory: ${archiveRoot}`);
      const archive = resolve(archiveRoot, `${ws.branch.replace("nona/", "")}-${publishedHead.slice(0, 8)}-${randomUUID()}`);
      if (!/^[a-f0-9]{40}$/i.test(publishedHead) || dirname(archive) !== archiveRoot)
        throw new Error("Invalid published head or archive destination");
      await beforeRemove();
      if (await workspaceHead(ws) !== publishedHead || !await workspaceClean(ws) ||
        await git(target, "rev-parse", "--abbrev-ref", "HEAD") !== ws.branch)
        throw new Error(`Workspace changed before archival; retained: ${target}`);
      // Detach the saved copy at exactly the already-published commit. Git
      // moves it without traversing/deleting its ignored contents.
      await git(target, "checkout", "--detach", "--no-overwrite-ignore", publishedHead);
      await git(repoDir, "worktree", "move", target, archive);
      if (await git(archive, "rev-parse", "HEAD") !== publishedHead || existsSync(target))
        throw new Error(`Workspace archive requires inspection: ${archive}`);
      pendingResumes.delete(ws.branch.slice("nona/issue-".length));
      onArchived(archive);
      return;
    }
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
    await checkWorkspacePaths(target);
    if (!publishedHead || await workspaceHead(ws) !== publishedHead || !await workspaceClean(ws, true))
      throw new Error(`Workspace has unpublished changes; retained: ${target}`);
    await git(repoDir, "worktree", "remove", target);
    pendingResumes.delete(ws.branch.slice("nona/issue-".length));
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

// Match only the worker's repository-root caches. Nested fixtures and tracked
// files (including deletions of historical cache entries) must remain visible.
const generatedCaches = [
  ".npm-cache/node-compile-cache", ".npm-cache/node-compile", ".npm-cache/_cacache",
  ".npm-cache/node-cache", ".nona-tmp/node-cache",
];
const cachePaths = generatedCaches.map(path => `:(top,icase)${path}`);
// Even a negative pathspec with a literal prefix can make git add reject
// an ignored directory (or its parent). Match the leading dot as a glob
// so Git never treats those paths as explicitly requested additions.
const automaticPaths = ["--", ".", ...generatedCaches.flatMap(path => {
  const root = `:(top,icase,exclude,glob)${path.replace(/^\./, "[.]")}`;
  return [root, `${root}/**`];
})];

async function stageWorkspace(dir: string): Promise<void> {
  // Do not silently unstage someone else's additions. Keep existing tracked
  // edits and deletions, including cleanups of previously committed caches.
  if (await git(dir, "diff", "--cached", "--no-renames", "--diff-filter=A", "--name-only", "--", ...cachePaths))
    throw new Error("New npm or Node compile cache files already staged. Workspace retained for review.");
  await git(dir, "add", "-u");
  await git(dir, "add", "-A", ...automaticPaths);
}

/** Commit anything the agent left uncommitted. Returns true if something was committed. */
export async function commitAll(ws: Workspace, message: string, beforeCommit?: () => Promise<void>): Promise<boolean> {
  await reattach(ws);
  const status = await git(ws.dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
  if (status) await stageWorkspace(ws.dir);
  const staged = status && await git(ws.dir, "diff", "--cached", "--name-only");
  if (!staged && !await git(ws.dir, "rev-parse", "--verify", "--quiet", "MERGE_HEAD").then(() => true, () => false)) return false;
  await beforeCommit?.();
  await git(ws.dir,
    "commit", "-m", message);
  return true;
}

/** Number of commits on the branch beyond base. */
export async function commitsAhead(ws: Workspace): Promise<number> {
  await reattach(ws);
  return Number(await git(ws.dir, "rev-list", "--count", `origin/${ws.base}..HEAD`));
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

const unreleased = "# Changelog\n\n## Unreleased\n\n";

// Both branches must have prepended complete, independently attributed bullets
// to the exact same history. Never infer a resolution from marker text alone.
function additions(base: string, side: string): string | undefined {
  if (!base.startsWith(unreleased) || !side.startsWith(unreleased)) return;
  const history = base.slice(unreleased.length);
  if (!history || !side.endsWith(history) || side.length <= base.length) return;
  const extra = side.slice(unreleased.length, side.length - history.length);
  if (!extra.endsWith("\n\n")) return;
  for (const entry of extra.slice(0, -2).split("\n\n")) {
    const [first, ...rest] = entry.split("\n");
    if (!first.startsWith("- ") || rest.some(line => !line.startsWith("  ")) || !/#\d+\b/.test(entry)) return;
  }
  return extra;
}

export async function resolveChangelogConflict(ws: Workspace): Promise<boolean> {
  const name = "CHANGELOG.md";
  const index = await git(ws.dir, "ls-files", "--unmerged", "-z");
  const entries = index.split("\0").filter(Boolean);
  if (entries.length !== 3 || entries.some((line, i) =>
    !line.startsWith("100644 ") || !line.endsWith(` ${i + 1}\t${name}`))) return false;
  if (await git(ws.dir, "ls-files", "--others", "--exclude-standard", "-z") ||
      await git(ws.dir, "diff", "--name-only", "-z", "--", ".", ":(exclude)CHANGELOG.md")) return false;
  const file = join(ws.dir, name);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || relative(file, await realpath(file)) !== "") return false;
  const blobs = await Promise.all([1, 2, 3].map(async stage => {
    const { stdout } = await execFileAsync("git", ["show", `:${stage}:${name}`],
      { cwd: ws.dir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    return stdout;
  }));
  if (blobs.some(text => /[\r\0\uFFFD]|^(?:<<<<<<<|=======|>>>>>>>|\|{7})/m.test(text))) return false;
  const [base, ours, theirs] = blobs;
  const local = additions(base, ours);
  const incoming = additions(base, theirs);
  if (!local || !incoming) return false;
  const issues = new Set(local.match(/#\d+\b/g));
  if (incoming.match(/#\d+\b/g)?.some(id => issues.has(id))) return false;
  const history = base.slice(unreleased.length);
  const current = await readFile(file, "utf8");
  const expected = unreleased + "<<<<<<< HEAD\n" + local.slice(0, -1) + "=======\n" +
    incoming.slice(0, -1) + `>>>>>>> origin/${ws.base}\n\n` + history;
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  if (current !== expected.replaceAll("\n", eol)) return false;
  await writeFile(file, (unreleased + local + incoming + history).replaceAll("\n", eol));
  await git(ws.dir, "diff", "--check");
  await git(ws.dir, "add", "--", name);
  await checkStagedResolution(ws);
  if (await hasConflicts(ws)) throw new Error("Changelog merge still has unresolved entries");
  return true;
}

/** Merge origin/base into the branch. Returns false (leaving the conflicts in place) on conflict. */
export async function mergeBaseInto(ws: Workspace): Promise<boolean> {
  const cleanNona = isNonaRepository(config.repo) &&
    !(await git(ws.dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"));
  await git(ws.dir, "fetch", "origin", ws.base);
  try {
    await git(ws.dir,
      "merge", "--no-commit", "--no-ff", `origin/${ws.base}`);
    return true;
  } catch (error) {
    if (await hasConflicts(ws)) {
      if (!cleanNona) return false;
      await checkWorkspacePaths(ws.dir);
      return resolveChangelogConflict(ws);
    }
    throw error;
  }
}

// Either parent may contain verbatim CI logs or patch context with trailing
// spaces. Check resolutions that differ from both parents, without exempting
// any path just because it looks like evidence.
async function checkStagedResolution(ws: Workspace): Promise<void> {
  const marker = await git(ws.dir, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
  if (!existsSync(marker)) {
    await git(ws.dir, "diff", "--cached", "--check");
    return;
  }
  const incoming = await git(ws.dir, "rev-parse", "--verify", "MERGE_HEAD^{commit}");
  const base = await git(ws.dir, "rev-parse", "--verify", `refs/remotes/origin/${ws.base}^{commit}`);
  if (incoming !== base) throw new Error("Merge source differs from the expected origin base");

  // NUL delimiters and literal pathspecs keep spaces and glob characters intact.
  // Avoid the Windows command line limit on merges with many changed paths.
  const { stdout } = await execFileAsync("git", ["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--"],
    { cwd: ws.dir, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout).split("\0");
  const check = (paths: string[]) => git(ws.dir, "--literal-pathspecs", "diff", "--cached", "--no-renames", "--check", incoming, "--", ...paths);
  let batch: string[] = [], size = 0;
  for (const name of names) {
    if (!name) continue;
    if (batch.length && size + name.length > 12_000) {
      await check(batch);
      batch = [];
      size = 0;
    }
    batch.push(name);
    size += name.length + 3;
  }
  if (batch.length) await check(batch);
}

/** Agents resolve file contents; the host owns the linked worktree's Git index. */
export async function stageResolvedConflicts(ws: Workspace): Promise<void> {
  // Never turn leftover conflict markers into ordinary staged content. Check both
  // views in case the agent could stage some files but not the complete merge.
  await git(ws.dir, "diff", "--check");
  await checkStagedResolution(ws);
  // Neither diff view includes new files. Preflight each before touching the
  // real index; Git recognizes /dev/null on Windows as well as POSIX hosts.
  const { stdout } = await execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z", ...automaticPaths],
    { cwd: ws.dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 3 * 60_000, windowsHide: true });
  const untracked = stdout.split("\0").filter(Boolean);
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
  await stageWorkspace(ws.dir);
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
      await git(repoDir,
        "tag", "-a", tag, sha, "-m", message);
    }
    await git(repoDir, "push", "origin", `refs/tags/${tag}`);
  });
}

/** Current commit of origin/<base>. */
export async function baseHead(base: string): Promise<string> {
  const out = await retryRead(() =>
    sh("git", ["ls-remote", "origin", `refs/heads/${base}`], repoDir, 3 * 60_000));
  const [sha, ref, ...extra] = out.split("\t");
  if (!/^[a-f\d]{40}$/i.test(sha) || ref !== `refs/heads/${base}` || extra.length)
    throw new Error(`Remote branch ${base} is missing or its head is unavailable`);
  return sha;
}
