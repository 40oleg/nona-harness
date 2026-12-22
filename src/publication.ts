import { changedFiles, push, pushProgress, workspaceHead, type Workspace } from "./git.js";
import * as gh from "./github.js";
import type { IssueLog } from "./log.js";
import { sh } from "./sh.js";

async function needsCIRefresh(issue: gh.Issue, ws: Workspace, beforeWrite?: () => Promise<void>): Promise<boolean> {
  // Unknown changed paths cannot safely imply that no additional validation is required.
  const ci = gh.ciLabels(issue, await changedFiles(ws));
  const existing = await gh.findOpenPR(ws.branch, ws.base);
  if (!existing) return false;
  const update = await gh.addPRLabels(existing, ci, beforeWrite);
  return update.added && await workspaceHead(ws) === update.headSha;
}

async function assertExpectedHead(ws: Workspace, expected: string | undefined) {
  if (expected !== undefined && await workspaceHead(ws) !== expected)
    throw new Error("Workspace HEAD changed after review; publication held.");
}

async function triggerCI(issue: gh.Issue, ws: Workspace, beforePush?: () => Promise<void>, reviewedHead?: string): Promise<string | undefined> {
  await beforePush?.();
  await assertExpectedHead(ws, reviewedHead);
  await sh("git", ["-c", "user.name=helgus", "-c", "user.email=oleg.merkulov701@gmail.com",
    "commit", "--allow-empty", "--only", "-m", `Trigger required CI for #${issue.number} after verifying PR labels`], ws.dir);
  let child: string | undefined;
  if (reviewedHead !== undefined) {
    const lineage = (await sh("git", ["rev-list", "--parents", "-1", "HEAD"], ws.dir)).split(" ");
    if (lineage.length !== 2 || !/^[a-f\d]{40}$/i.test(lineage[0]) || lineage[1] !== reviewedHead)
      throw new Error("CI trigger is not a direct child of the reviewed head; publication held.");
    child = lineage[0];
    const trees = (await sh("git", ["rev-parse", `${reviewedHead}^{tree}`, `${child}^{tree}`], ws.dir)).split(/\r?\n/);
    if (trees.length !== 2 || !/^[a-f\d]{40}$/i.test(trees[0]) || trees[0] !== trees[1])
      throw new Error("CI trigger tree differs from the reviewed head; publication held.");
  }
  await beforePush?.();
  await assertExpectedHead(ws, child);
  await sh("git", ["push", "origin", `${child ?? "HEAD"}:refs/heads/${ws.branch}`], ws.dir);
  return child;
}

/** Intermediate/resumed work can already have a PR and must obey the same label ordering. */
export async function publishProgress(issue: gh.Issue, ws: Workspace, beforeWrite?: () => Promise<void>): Promise<void> {
  if (await needsCIRefresh(issue, ws, beforeWrite)) await triggerCI(issue, ws, beforeWrite);
  else await pushProgress(ws, beforeWrite);
}

/** Maintenance updates also synchronize an existing PR and need verified CI labels first. */
export async function pushWithVerifiedLabels(issue: gh.Issue, ws: Workspace,
  beforePush?: () => Promise<void>, previousHead?: string): Promise<void> {
  if (await needsCIRefresh(issue, ws, beforePush)) await triggerCI(issue, ws, beforePush);
  else {
    const head = previousHead && await workspaceHead(ws);
    if (head && head === previousHead) throw new Error("PR repair produced no new commit to trigger CI");
    await beforePush?.();
    await push(ws, beforePush, head);
  }
}

/** Publish only after CI labels are known and verified before the relevant PR synchronize event. */
export async function publishPR(issue: gh.Issue, ws: Workspace, base: string,
  out: { body: string; draft?: boolean; reviewedHead?: string; hostedEvidence?: string }, ilog: Pick<IssueLog, "info">,
  beforeWrite?: () => Promise<void>): Promise<{ url: string; head: string }> {
  let approved = out.reviewedHead;
  const guard = async () => {
    await beforeWrite?.();
    await assertExpectedHead(ws, approved);
  };
  await assertExpectedHead(ws, approved);
  const ci = gh.ciLabels(issue, await changedFiles(ws));
  if (ws.base !== base || ws.branch !== `nona/issue-${issue.number}`) throw new Error("Unexpected publication workspace");
  let url = await gh.findOpenPR(ws.branch, base);
  if (ci.length) ilog.info(`CI labels: ${ci.join(", ")}`);
  if (url) {
    const remote = await gh.stagePR(url, issue, ws.branch, base, out.body, ci, guard);
    // A retry may see an unchanged head whose original opening event missed CI labels.
    if (ci.length && remote === await workspaceHead(ws)) approved = await triggerCI(issue, ws, beforeWrite, approved);
    else await push(ws, guard, approved);
  } else {
    await push(ws, guard, approved);
    url = await gh.openPR(issue, ws.branch, base, out.body, true, ci, guard);
    if (ci.length) approved = await triggerCI(issue, ws, beforeWrite, approved);
  }
  const head = await workspaceHead(ws);
  if (approved !== undefined && head !== approved) throw new Error("Published workspace HEAD changed after review.");
  // An exact, explicitly approved hosted-evidence handoff is reviewable
  // immediately. Its evidence marker independently prevents automatic merge.
  const evidenceReview = !!out.reviewedHead && !!out.hostedEvidence && out.body.startsWith("<!-- nona-hosted-evidence -->");
  await gh.finishPR(url, issue, ws.branch, base, out.body, ci, !!out.draft && !evidenceReview, head, guard);
  return { url, head };
}
