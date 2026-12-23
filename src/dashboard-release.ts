import { config, isNona } from "./config.js";
import * as gh from "./github.js";
import { latestTagPush, releaseMetadata } from "./release-status.js";
import type { ReleaseEvidence, ReleaseScope } from "./dashboard-progress.js";

interface Run {
  id: number;
  name: string;
  head_sha: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  run_started_at: string;
  run_attempt: number;
}

const newestAttempt = (a: Run, b: Run) =>
  Date.parse(b.run_started_at) - Date.parse(a.run_started_at) || b.id - a.id || b.run_attempt - a.run_attempt;

async function runProgress(run: Run): Promise<{ fraction: number; detail: string }> {
  if (run.status === "completed") return {
    fraction: run.conclusion === "success" ? 1 : 0,
    detail: "Completed: " + (run.conclusion ?? "unknown"),
  };
  if (run.status !== "in_progress") return { fraction: 0, detail: run.status };
  const response = await gh.maintenanceAPI(`repos/${config.repo}/actions/runs/${run.id}/jobs?per_page=100`);
  const jobs = Array.isArray(response?.jobs) ? response.jobs : [];
  const steps = jobs.flatMap((job: any) => Array.isArray(job.steps) ? job.steps : []);
  const meaningful = steps.filter((step: any) => step.conclusion !== "skipped");
  const completed = meaningful.filter((step: any) => step.conclusion === "success").length;
  const current = meaningful.filter((step: any) => step.status === "in_progress").map((step: any) => step.name).filter(Boolean);
  return {
    fraction: meaningful.length ? Math.min(0.95, completed / meaningful.length) : 0,
    detail: `${completed}/${meaningful.length || "?"} steps` + (current.length ? " · " + current.join(", ") : " · running"),
  };
}

async function benchmarkEvidence(scope: ReleaseScope, sourceSha: string): Promise<ReleaseEvidence["benchmark"]> {
  try {
    const response = await gh.maintenanceAPI(`repos/${config.repo}/actions/workflows/release-benchmark.yml/runs?per_page=50`);
    const releaseIssue = scope.members.find(member => member.release);
    const branch = releaseIssue ? new RegExp(`^(?:nona/issue-${releaseIssue.number}$|issue-${releaseIssue.number}-(?:release|benchmark-preview)(?:-|$))`) : null;
    const runs = (response.workflow_runs as Run[]).sort(newestAttempt);
    const newest = runs.find(run => run.head_sha === sourceSha) ??
      runs.find(run => branch?.test(run.head_branch ?? ""));
    if (!newest) return { fraction: 0, detail: "Awaiting a benchmark run for this release" };
    const progress = await runProgress(newest);
    const provisional = newest.head_sha !== sourceSha;
    return { fraction: progress.fraction * (provisional ? 0.9 : 1),
      detail: progress.detail + (provisional ? " · preview source; final source must match" : ""), runId: newest.id, provisional };
  } catch {
    return { fraction: 0, detail: "Benchmark evidence unavailable" };
  }
}

const nonaMainWorkflows = ["check", "program corpus", "formal-verification", "pages", "native-platforms", "self-hosting", "HTTP keep-alive regression"];

async function mainValidation(sha: string, base: string): Promise<ReleaseEvidence["mainChecks"]> {
  try {
    const response = await gh.maintenanceAPI(`repos/${config.repo}/actions/runs?head_sha=${sha}&event=push&per_page=100`);
    if (!Array.isArray(response.workflow_runs) || response.workflow_runs.length !== response.total_count)
      throw new Error("Incomplete run inventory");
    const byName = new Map<string, Run>();
    for (const run of (response.workflow_runs as Run[]).sort(newestAttempt)) {
      if (run.head_sha !== sha || run.head_branch !== base || run.name === "CI timing report") continue;
      if (!byName.has(run.name)) byName.set(run.name, run);
    }
    const required = isNona ? nonaMainWorkflows : [...byName.keys()];
    return { total: required.length, passed: required.filter(name => {
      const run = byName.get(name);
      return run?.status === "completed" && run.conclusion === "success";
    }).length };
  } catch { return { passed: 0, total: 0 }; }
}

/** Independent observation for the readiness estimate. No mutation or dispatch. */
export async function dashboardReleaseEvidence(scope: ReleaseScope): Promise<ReleaseEvidence> {
  const base = config.baseBranch || await gh.defaultBranch();
  const tag = scope.version.startsWith("v") ? scope.version : "v" + scope.version;
  const tagSha = await gh.tagCommit(tag);
  const closed = scope.members.find(member => member.release && member.state === "CLOSED");
  // Main can move on after publication. Never use a later commit to certify an older release.
  const releaseSha = tagSha ?? (closed && await gh.closingMergeCommit(closed.number, base));
  const sourceSha = releaseSha ?? (await gh.maintenanceAPI(`repos/${config.repo}/git/ref/heads/${encodeURIComponent(base)}`))?.object?.sha;
  if (!/^[0-9a-f]{40}$/i.test(sourceSha)) throw new Error("Release source unavailable");
  const [benchmark, mainChecks] = await Promise.all([
    benchmarkEvidence(scope, sourceSha), releaseSha ? mainValidation(releaseSha, base) : { passed: 0, total: 0 },
  ]);
  const empty: ReleaseEvidence = { benchmark, mainChecks, tag: false, workflow: { fraction: 0, detail: "Tag not created" },
    published: false, assets: { uploaded: 0, required: config.releaseRequiredAssets.length }, publicationVerified: false };
  if (!tagSha) return empty;
  const [release, runs] = await Promise.all([gh.releaseForTag(tag), gh.releaseWorkflowRuns(tagSha, tag)]);
  const run = latestTagPush(tag, tagSha, runs);
  const workflow = run ? await runProgress({ ...run, name: config.releaseWorkflow }) : { fraction: 0, detail: "Release workflow unavailable" };
  const { published, assets, error } = releaseMetadata(tag, release, config.releaseRequiredAssets);
  return { ...empty, tag: true, workflow, published, assets, publicationVerified: !error && workflow.fraction === 1 };
}
