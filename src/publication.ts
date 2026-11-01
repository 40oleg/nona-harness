import { changedFiles, push, pushProgress, type Workspace } from "./git.js";
import * as gh from "./github.js";
import type { IssueLog } from "./log.js";
import { sh } from "./sh.js";

async function prepareLabels(issue: gh.Issue, ws: Workspace, finalPublication = false) {
  // Unknown changed paths cannot safely imply that no additional validation is required.
  const ci = gh.ciLabels(issue, await changedFiles(ws));
  const existing = await gh.findOpenPR(ws.branch);
  let refresh = false;
  if (existing) {
    const update = await gh.addPRLabels(existing, ci);
    if (update.added || (finalPublication && ci.length > 0)) {
      const localHead = await sh("git", ["rev-parse", "HEAD"], ws.dir);
      if (!/^[a-f\d]{40}$/i.test(localHead)) throw new Error("Invalid local Git head while repairing CI labels");
      refresh = localHead === update.headSha;
    }
  }
  return { ci, existing, refresh };
}

async function triggerCI(issue: gh.Issue, ws: Workspace, beforePush?: () => Promise<void>): Promise<void> {
  await beforePush?.();
  await sh("git", ["-c", "user.name=helgus", "-c", "user.email=oleg.merkulov701@gmail.com",
    "commit", "--allow-empty", "-m", `Trigger required CI for #${issue.number} after verifying PR labels`], ws.dir);
  await beforePush?.();
  await sh("git", ["push", "origin", `HEAD:refs/heads/${ws.branch}`], ws.dir);
}

/** Intermediate/resumed work can already have a PR and must obey the same label ordering. */
export async function publishProgress(issue: gh.Issue, ws: Workspace): Promise<void> {
  const { refresh } = await prepareLabels(issue, ws);
  if (refresh) await triggerCI(issue, ws);
  else await pushProgress(ws);
}

/** Maintenance updates also synchronize an existing PR and need verified CI labels first. */
export async function pushWithVerifiedLabels(issue: gh.Issue, ws: Workspace, beforePush?: () => Promise<void>): Promise<void> {
  const { refresh } = await prepareLabels(issue, ws);
  if (refresh) await triggerCI(issue, ws, beforePush);
  else {
    await beforePush?.();
    await push(ws, beforePush, true);
  }
}

/** Publish only after CI labels are known and verified before the relevant PR synchronize event. */
export async function publishPR(issue: gh.Issue, ws: Workspace, base: string,
  out: { body: string; draft?: boolean }, ilog: Pick<IssueLog, "info">): Promise<string> {
  // A prior attempt may have created the PR but failed metadata verification.
  // Final publication must synchronize that unchanged head even if its labels
  // are already visible on retry; intermediate maintenance avoids this repeat.
  const { ci, existing, refresh } = await prepareLabels(issue, ws, true);
  if (ci.length) ilog.info(`CI labels: ${ci.join(", ")}`);
  if (existing) {
    if (refresh) await triggerCI(issue, ws);
    else await push(ws);
    return existing;
  }
  // Creating a PR requires a remote branch. GitHub may emit `opened` before gh's
  // label mutation is visible, so a fresh synchronize event follows read-back.
  await push(ws);
  const url = await gh.openPR(issue, ws.branch, base, out.body, out.draft, ci);
  if (ci.length) await triggerCI(issue, ws);
  return url;
}
