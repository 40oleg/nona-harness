import { changedFiles, push, pushProgress, type Workspace } from "./git.js";
import * as gh from "./github.js";
import type { IssueLog } from "./log.js";
import { sh } from "./sh.js";

async function prepareLabels(issue: gh.Issue, ws: Workspace) {
  // Unknown changed paths cannot safely imply that no additional validation is required.
  const ci = gh.ciLabels(issue, await changedFiles(ws));
  const existing = await gh.findOpenPR(ws.branch);
  if (existing) await gh.addPRLabels(existing, ci);
  return { ci, existing };
}

/** Intermediate/resumed work can already have a PR and must obey the same label ordering. */
export async function publishProgress(issue: gh.Issue, ws: Workspace): Promise<void> {
  await prepareLabels(issue, ws);
  await pushProgress(ws);
}

/** Maintenance updates also synchronize an existing PR and need verified CI labels first. */
export async function pushWithVerifiedLabels(issue: gh.Issue, ws: Workspace): Promise<void> {
  await prepareLabels(issue, ws);
  await push(ws);
}

/** Publish only after CI labels are known and verified before the relevant PR synchronize event. */
export async function publishPR(issue: gh.Issue, ws: Workspace, base: string,
  out: { body: string; draft?: boolean }, ilog: Pick<IssueLog, "info">): Promise<string> {
  const { ci, existing } = await prepareLabels(issue, ws);
  if (ci.length) ilog.info(`CI labels: ${ci.join(", ")}`);
  if (existing) {
    await push(ws);
    return existing;
  }
  // Creating a PR requires a remote branch. GitHub may emit `opened` before gh's
  // label mutation is visible, so a fresh synchronize event follows read-back.
  await push(ws);
  const url = await gh.openPR(issue, ws.branch, base, out.body, out.draft, ci);
  if (ci.length) {
    await sh("git", ["-c", "user.name=helgus", "-c", "user.email=oleg.merkulov701@gmail.com",
      "commit", "--allow-empty", "-m", `Trigger required CI for #${issue.number} after verifying PR labels`], ws.dir);
    await sh("git", ["push", "origin", `HEAD:refs/heads/${ws.branch}`], ws.dir);
  }
  return url;
}
