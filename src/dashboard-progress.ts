export interface ReleaseMember {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  stateReason?: string | null;
  labels: string[];
  release: boolean;
}

export interface ReleaseScope {
  number: number;
  version: string;
  closed: boolean;
  /** GitHub's total includes open pull requests, unlike members below. */
  openMembers?: number;
  members: ReleaseMember[];
}

export interface ReleaseEvidence {
  benchmark: { fraction: number; detail: string; runId?: number; provisional?: boolean };
  mainChecks: { passed: number; total: number };
  tag: boolean;
  workflow: { fraction: number; detail: string };
  published: boolean;
  assets: { uploaded: number; required: number };
  publicationVerified: boolean;
}

interface CheckEvidence {
  issue?: number;
  total: number;
  passed: number;
  pending: number;
  failed: number;
  neutral?: number;
  verified?: boolean;
  draft?: boolean;
}

interface WorkerEvidence { issue: number; phase: string }

const clamp = (n: number) => Math.min(1, Math.max(0, n));
const weight = (member: ReleaseMember) => member.labels.includes("complex") ? 3 : 1;
const excluded = (member: ReleaseMember) => member.state === "CLOSED" && ["not_planned", "duplicate"].includes(member.stateReason ?? "");

function implementation(member: ReleaseMember, worker: WorkerEvidence | undefined, pr: CheckEvidence | undefined, label: string): number {
  if (member.state === "CLOSED" || (pr && !pr.draft)) return 1;
  if (pr?.draft) return 0.8;
  if (member.labels.includes(label + ":done")) return 0.85;
  const phase = worker?.phase ?? "";
  const part = phase.match(/impl\s+(\d+)\s*\/\s*(\d+)/i);
  if (part && Number(part[2]) > 0)
    return clamp(0.15 + 0.65 * (Number(part[1]) - 0.5) / Number(part[2]));
  if (/review|fix|publishing|commit/i.test(phase)) return 0.85;
  if (/impl/i.test(phase)) return 0.45;
  if (/plan|triage/i.test(phase)) return 0.12;
  if (worker) return 0.04;
  return 0;
}

function validation(pr: CheckEvidence | undefined): number {
  if (!pr || !pr.passed) return 0;
  if (pr.verified && !pr.pending && !pr.failed) return 1;
  const required = Math.max(1, pr.total - (pr.neutral ?? 0));
  // Successful individual checks earn partial credit; current integration
  // evidence is required to claim all the validation points.
  return Math.min(0.9, clamp(pr.passed / required));
}

/**
 * Explicit readiness model, not a time prediction or a release gate.
 * 80 points track weighted engineering stages, 20 track release preparation,
 * hosted benchmarks, validation of the release commit, and publication.
 */
export function releaseProgress(scope: ReleaseScope, checks: CheckEvidence[], workers: WorkerEvidence[],
  label: string, evidence?: ReleaseEvidence) {
  const members = scope.members.filter(m => !m.release && !excluded(m));
  const releaseMembers = scope.members.filter(m => m.release && !excluded(m));
  const rows = members.map(member => {
    const pr = checks.find(c => c.issue === member.number);
    const worker = workers.find(w => w.issue === member.number);
    const closed = member.state === "CLOSED";
    const code = implementation(member, worker, pr, label);
    const ci = closed ? 1 : validation(pr);
    return { number: member.number, title: member.title, weight: weight(member), implementation: code,
      validation: ci, integrated: Number(closed), readiness: Math.round(100 * (0.5 * code + 0.3125 * ci + 0.1875 * Number(closed))) };
  });
  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  const weighted = (metric: "implementation" | "validation" | "integrated") => totalWeight ?
    rows.reduce((sum, row) => sum + row.weight * row[metric], 0) / totalWeight : Number(releaseMembers.length > 0);
  const releaseClosed = releaseMembers.length > 0 && releaseMembers.every(m => m.state === "CLOSED");
  const releasePrepared = releaseMembers.length ? releaseMembers.reduce((sum, member) => sum + implementation(member,
    workers.find(w => w.issue === member.number), checks.find(c => c.issue === member.number), label), 0) / releaseMembers.length : 0;
  const verified = evidence?.publicationVerified ?? false;
  const completeMilestone = scope.closed && (scope.openMembers ?? 0) === 0 &&
    releaseClosed && rows.every(r => r.integrated) && verified;
  const steps = [
    { title: "Implementation & review", weight: 40, fraction: weighted("implementation"), detail: "Weighted by issue complexity and actual implementation phase" },
    { title: "PR validation", weight: 25, fraction: weighted("validation"), detail: "Successful checks; full credit requires verified integration" },
    { title: "Integrated issues", weight: 15, fraction: weighted("integrated"), detail: rows.filter(r => r.integrated).length + "/" + rows.length + " completed issues (weighted)" },
    { title: "Release benchmark", weight: 8, fraction: evidence?.benchmark.fraction ?? 0, detail: evidence?.benchmark.detail ?? "Awaiting benchmark evidence" },
    { title: "Release metadata", weight: 4, fraction: releaseClosed ? 1 : releasePrepared * 0.8, detail: releaseClosed ? "Release issue closed" : "Release preparation / merge" },
    { title: "Release commit validation", weight: 3, fraction: evidence?.mainChecks.total ? evidence.mainChecks.passed / evidence.mainChecks.total : 0,
      detail: evidence?.mainChecks.total ? evidence.mainChecks.passed + "/" + evidence.mainChecks.total + " checks passed" : "Release commit pending" },
    { title: "Tag & publication", weight: 3, fraction: (Number(evidence?.tag ?? false) + (evidence?.workflow.fraction ?? 0) + Number(evidence?.published ?? false)) / 3,
      detail: evidence?.workflow.detail ?? "Tag and release workflow pending" },
    { title: "Release assets", weight: 1, fraction: evidence?.assets.required ? evidence.assets.uploaded / evidence.assets.required : Number(verified),
      detail: evidence?.assets.required ? evidence.assets.uploaded + "/" + evidence.assets.required + " uploaded" : "Assets pending" },
    { title: "Milestone closure", weight: 1, fraction: Number(completeMilestone),
      detail: completeMilestone ? "Milestone closed; publication verified" : "Waiting for verified publication and milestone closure" },
  ].map(step => ({ ...step, fraction: clamp(step.fraction), earned: Math.round(step.weight * clamp(step.fraction) * 10) / 10 }));
  const exact = steps.reduce((sum, step) => sum + step.weight * step.fraction, 0);
  const complete = steps.every(step => step.fraction === 1);
  return { percent: complete ? 100 : Math.min(99.9, Math.round(exact * 10) / 10), steps, issues: rows, totalWeight,
    excluded: scope.members.filter(excluded).length, benchmarkRun: evidence?.benchmark.runId ?? null,
    provisional: evidence?.benchmark.provisional ?? false };
}
