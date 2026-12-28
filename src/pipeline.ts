import { workerRules } from "./worker-rules.js";
import { isNonaTarget } from "./nona-target.js";
import { runAgent, type AgentResult, type AuthMode } from "./agent.js";
import { AgentCleanupError } from "./agent-process.js";
import { config } from "./config.js";
import { commitAll, priorWork, workspaceClean, workspaceHead, type Workspace } from "./git.js";
import * as git from "./git.js";
import { publishProgress } from "./publication.js";
import * as gh from "./github.js";
import { setPhase, type IssueLog } from "./log.js";
import {
  DEEP_PLANNER, FALLBACK_ERRORS, FIXER, IMPLEMENTER, isAvailable, markUnavailable, REVIEWERS, TRIAGE, MODEL,
  type Difficulty, type Tier,
} from "./models.js";

/** Thrown when credits / limits run out — the issue goes back to the queue, not to "failed". */
export class StopError extends Error {
  constructor(readonly stop: "billing" | "rate_limit" | "network", readonly resetsAt?: number) {
    super(`agent stopped: ${stop}`);
  }
}

export interface Subtask {
  title: string;
  instructions: string;
  difficulty: Difficulty;
  /** Tier that actually did it. */
  doneBy?: Tier;
  summary?: string;
}

export interface Plan {
  complexity: "simple" | "moderate" | "complex";
  rationale: string;
  subtasks: Subtask[];
  plannedBy: Tier | "fallback";
  /** Only when an interrupted attempt left commits on the branch. */
  priorWork?: "continue" | "redo";
}

export interface Outcome {
  hostedEvidence?: string;
  body: string;
  draft: boolean;
  /** Exact implementation commit approved by the required reviewer. */
  reviewedHead?: string;
  /** Completed reviewer findings retained when implementation cannot yet be published. */
  reviewFailure?: string;
  /** Every step reported that nothing had to change (e.g. a verification task that passed). */
  noChangesNeeded: boolean;
}

const NO_CHANGES = "NONA_RESULT: no-changes-needed";
const HOSTED_REQUIRED = "NONA_RESULT: hosted-evidence-required";
const finalLine = (s: Subtask) => s.summary?.trimEnd().split(/\r?\n/).at(-1);
const verifiedNoChange = (s: Subtask) => finalLine(s) === NO_CHANGES;
const needsHostedEvidence = (s: Subtask) => isNonaTarget(config.repo) && finalLine(s) === HOSTED_REQUIRED;

interface Ctx {
  timing?: (elapsedMs: number, firstStart: number) => void;
  issue: gh.Issue;
  ws: Workspace;
  mode: AuthMode;
  signal: AbortSignal;
  log: IssueLog;
  beforeWrite?: () => Promise<void>;
  reviewRequired: boolean;
  ahead?: boolean;
  /** Commits an interrupted earlier run left on the branch (git log + diffstat), if any. */
  prior?: string;
}

// ---- running a step with model fallback -----------------------------------------------------

async function step(
  ctx: Ctx, label: string, tiers: Tier[], prompt: string, opts: { readOnly?: boolean; maxTurns?: number } = {},
  readOnlyHead?: string,
): Promise<{ r: AgentResult; tier: Tier }> {
  const chain = tiers.filter(isAvailable);
  if (chain.length === 0) chain.push(tiers[tiers.length - 1]);
  for (let i = 0; i < chain.length; i++) {
    const tier = chain[i];
    await ctx.beforeWrite?.();
    if (opts.readOnly) {
      readOnlyHead ??= await workspaceHead(ctx.ws);
      if (!await workspaceClean(ctx.ws)) throw new Error(`${label}: uncommitted work before read-only agent; workspace retained.`);
    }
    setPhase(ctx.issue.number, label, tier);
    const started = Date.now();
    const r = await runAgent({
      issue: ctx.issue.number, log: ctx.log, label,
      prompt: (ctx.ahead ? "Owner opted into advance implementation. This selected issue may be implemented and reviewed before the preceding release is published. Do not merge into main, prepare or publish releases, or start dependent work. All claim and CI requirements apply.\n\n" : "") +
        `${prompt}\n\nHarness rules:\n${workerRules(opts.readOnly ? "read-only" : "implementation")}`,
      cwd: ctx.ws.dir, model: MODEL[tier], mode: ctx.mode, signal: ctx.signal, ...opts,
    }).finally(() => ctx.timing?.(Date.now() - started, started));
    if (r.error === "cleanup_failed") throw new AgentCleanupError(r.text);
    ctx.signal.throwIfAborted();
    await ctx.beforeWrite?.();
    if (readOnlyHead !== undefined) {
      if (await workspaceHead(ctx.ws) !== readOnlyHead)
        throw new Error(`${label}: read-only agent HEAD changed; workspace retained for coordinator intervention.`);
      if (!await workspaceClean(ctx.ws))
        throw new Error(`${label}: read-only agent changed workspace files; workspace retained for coordinator intervention.`);
    }
    if (r.stop === "billing") throw new StopError("billing");
    const next = chain[i + 1];
    if (next && r.error && FALLBACK_ERRORS.has(r.error)) {
      markUnavailable(tier, r.resetsAt ?? Date.now() + 60 * 60_000, r.error);
      ctx.log.warn(`${label} · ${tier} failed (${r.error}) → falling back to ${next}`);
      continue;
    }
    if (r.stop === "rate_limit") throw new StopError("rate_limit", r.resetsAt);
    if (r.stop === "network") throw new StopError("network");
    return { r, tier };
  }
  throw new Error("no model left to run " + label);
}

/** Accept a single, complete answer. Examples embedded in prose are not decisions. */
function responseJson(r: AgentResult): any {
  if (!r.ok || r.error || r.timedOut) return null;
  const text = r.text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  try { return JSON.parse(fenced?.[1] ?? text); } catch { return null; }
}

const issueBlock = (i: gh.Issue) => `Issue #${i.number}: ${i.title}\n\n${i.body?.trim() || "(no description)"}`;

// ---- 1. planning ----------------------------------------------------------------------------

function plannerPrompt(ctx: Ctx, deep: boolean): string {
  return `You are the planner of an automated coding harness for the repository ${config.repo} (checked out in the current directory). Do NOT modify any files.
${deep ? "\nA quick triage judged this issue complex. Plan it carefully: read the relevant code before deciding.\n" : ""}
${issueBlock(ctx.issue)}
${ctx.prior ? `
IMPORTANT: an earlier attempt at this issue was interrupted. The branch already contains its commits:

${ctx.prior}

Inspect them (\`git log -p origin/${ctx.ws.base}..HEAD\`) and decide:
- "continue": they are a sound partial (or complete) solution → plan ONLY the remaining work (an empty subtasks list is fine if nothing is left).
- "redo": the prior work needs replacement → the harness preserves the branch and PR for coordinator intervention.
Put the decision into "prior_work".
` : ""}
1. Explore the repository just enough to understand what the issue needs (structure, relevant files, tests).
2. Split the work into 1–${config.maxSubtasks} sequential subtasks. Prefer ONE subtask unless the work naturally separates into reviewable steps. Each subtask is done by a separate agent, in order, on the same branch, seeing the previous commits — so each must be self-contained.
3. Rate each subtask's difficulty. It selects the model that implements it, so be accurate: overrating wastes money, underrating produces bad code.
   - "trivial": mechanical — docs, config, renames, adding a small file, an obvious one-line fix.
   - "standard": an ordinary bug fix or feature in a few files with a clear approach.
   - "hard": subtle or cross-cutting — algorithms, concurrency, security, performance, unclear root cause, large refactors.
4. Rate the issue overall: "simple", "moderate" or "complex" (complex = needs careful design and a senior review).
${isNonaTarget(config.repo) ? `Plan the implementation, measurement tooling and tests that can be completed locally. Identify measurements
requiring a published PR in the rationale. Collecting or recording those results is a follow-up after publication.
If prior work already implements everything except that follow-up, continue with an empty subtasks list for review.` : ""}

Reply with ONLY a JSON object in a \`\`\`json block:
{"complexity": "simple|moderate|complex", "rationale": "1-2 sentences",${ctx.prior ? ' "prior_work": "continue|redo",' : ""} "subtasks": [{"title": "short", "instructions": "precise, self-contained: what to change, which files, how to verify", "difficulty": "trivial|standard|hard"}]}`;
}

function normalizePlan(raw: any, by: Tier, resumed = false): Plan | null {
  if (resumed && raw?.prior_work === "redo")
    throw new Error("Planner requested a redo. Prior commits and PR preserved for coordinator intervention.");
  if (resumed && raw?.prior_work !== "continue") return null;
  const diffs: Difficulty[] = ["trivial", "standard", "hard"];
  if (!Array.isArray(raw?.subtasks) || raw.subtasks.length > config.maxSubtasks ||
      !["simple", "moderate", "complex"].includes(raw.complexity) ||
      !raw.subtasks.every((s: any) => typeof s?.title === "string" && s.title.trim() &&
        diffs.includes(s.difficulty) && typeof (s.instructions ?? s.description ?? "") === "string")) return null;
  const priorWork = resumed ? "continue" : undefined;
  if (raw.subtasks.length === 0 && priorWork !== "continue") return null;
  const subtasks: Subtask[] = raw.subtasks.map((s: any) => ({
    title: s.title.trim().slice(0, 200),
    instructions: s.instructions ?? s.description ?? "",
    difficulty: s.difficulty,
  }));
  let complexity: Plan["complexity"] = raw.complexity;
  if (subtasks.some((s) => s.difficulty === "hard")) complexity = "complex";
  return { complexity, rationale: String(raw.rationale ?? ""), subtasks, plannedBy: by, priorWork };
}

async function plan(ctx: Ctx): Promise<Plan> {
  const triage = await step(ctx, "triage", [TRIAGE], plannerPrompt(ctx, false), { readOnly: true, maxTurns: 30 });
  let p = normalizePlan(responseJson(triage.r), triage.tier, ctx.ws.resumed);
  if (!p) ctx.log.warn("triage · could not parse a plan from the answer");

  if (!p || p.complexity === "complex") {
    ctx.log.info(`${p ? "triage says complex" : "no usable triage"} → deep planning with ${DEEP_PLANNER}`);
    const deep = await step(ctx, "plan", [DEEP_PLANNER], plannerPrompt(ctx, true), { readOnly: true, maxTurns: 40 });
    const p2 = normalizePlan(responseJson(deep.r), deep.tier, ctx.ws.resumed);
    if (!p2) ctx.log.warn("plan · could not parse a plan from the answer");
    if (p2 && p?.complexity === "complex") p2.complexity = "complex";
    p = p2 ?? p;
  }
  if (!p && ctx.ws.resumed)
    throw new Error("No valid prior_work decision to continue. Prior commits and PR preserved for coordinator intervention.");
  return p ?? {
    complexity: "complex",
    rationale: "Planner output could not be parsed; solving the issue in one step.",
    subtasks: [{ title: ctx.issue.title, instructions: "Resolve the issue as described.", difficulty: "standard" }],
    plannedBy: "fallback",
  };
}

function planTable(p: Plan): string {
  const rows = p.subtasks.map((s, i) => {
    const model = s.doneBy ?? IMPLEMENTER[s.difficulty];
    return `| ${i + 1} | ${s.title.replace(/\|/g, "\\|")} | ${s.difficulty} | ${model} |`;
  });
  return [
    `**Complexity:** ${p.complexity} · planned by ${p.plannedBy}${p.rationale ? ` — ${p.rationale}` : ""}`,
    "",
    "| # | Step | Difficulty | Model |",
    "|---|------|------------|-------|",
    ...rows,
  ].join("\n");
}

// ---- 2. implementation ----------------------------------------------------------------------

function implementPrompt(ctx: Ctx, p: Plan, i: number): string {
  const s = p.subtasks[i];
  const overview = p.subtasks
    .map((t, j) => `${j + 1}. [${j < i ? "done" : j === i ? "YOU" : "later"}] ${t.title}`)
    .join("\n");
  return `You are implementing step ${i + 1} of ${p.subtasks.length} for a GitHub issue in ${config.repo} (git checkout in the current directory; the work branch is already checked out).

${issueBlock(ctx.issue)}

Plan:
${overview}

Your step: ${s.title}
Instructions: ${s.instructions || "(see the issue)"}

Rules:
- Do only your step; later steps are done by other agents. Earlier steps are already committed (see git log).
- Run the relevant tests / linters if the project has them, and make them pass.
- Finish with a short summary of what you changed (mention which tests you ran).
${isNonaTarget(config.repo) ? `- If all implementation, tests and measurement tooling are present and your only remaining work is to collect
and document evidence that requires a published PR, identify the workflow and missing measurements, then end
with the line \`${HOSTED_REQUIRED}\`. Never use this for failed checks, missing coverage or other incomplete work.` : ""}
- If your step turns out to need no change to the repository at all (e.g. a check that already passes), leave the checkout unchanged, explain the evidence in your summary, and end it with the line \`${NO_CHANGES}\`.`;
}

const ranOut = (r: AgentResult) => !r.ok && (r.timedOut || /error_max_turns/.test(r.text));

async function saveProgress(ctx: Ctx, message: string, previous: string): Promise<string> {
  await ctx.beforeWrite?.();
  await commitAll(ctx.ws, message, ctx.beforeWrite);
  const head = await workspaceHead(ctx.ws);
  if (head === previous) return head;
  // A resumed branch can already feed a ready PR. Keep unreviewed commits local.
  if (ctx.reviewRequired) return head;
  // Keep intermediate commits local while an existing Nona PR could trigger
  // another matrix. Final publication still verifies labels and the exact head.
  if (isNonaTarget(config.repo) && await gh.findOpenPR(ctx.ws.branch, ctx.ws.base)) return head;
  await publishProgress(ctx.issue, ctx.ws, ctx.beforeWrite);
  return head;
}

/**
 * Run a work step; if the agent runs out of turns or time, keep what it did (commit + push) and let
 * a fresh agent continue from there, up to NONA_STEP_CONTINUATIONS times.
 */
async function workStep(ctx: Ctx, label: string, tier: Tier, prompt: string, commitMsg: string): Promise<{ r: AgentResult; tier: Tier; changed: boolean }> {
  const start = await workspaceHead(ctx.ws);
  let head = start;
  let res = await step(ctx, label, [tier], prompt);
  for (let k = 1; ranOut(res.r) && k <= config.stepContinuations; k++) {
    head = await saveProgress(ctx, `${commitMsg} (partial)`, head);
    ctx.log.warn(`${label} · ran out of ${res.r.timedOut ? "time" : "turns"} → continuation ${k}/${config.stepContinuations}`);
    res = await step(ctx, `${label} cont ${k}`, [tier], `${prompt}

IMPORTANT: a previous agent worked on exactly this and ran out of ${res.r.timedOut ? "time" : "turns"}. Its partial work is committed on this branch (see \`git log -p origin/${ctx.ws.base}..HEAD\` and \`git status\`). Continue from where it stopped: do not redo finished parts, finish the rest and verify. Be economical with turns — avoid re-reading large files you do not need.`);
  }
  if (res.r.ok) head = await saveProgress(ctx, commitMsg, head);
  return { ...res, changed: head !== start };
}

async function implement(ctx: Ctx, p: Plan): Promise<string[]> {
  const incomplete: string[] = [];
  for (let i = 0; i < p.subtasks.length; i++) {
    const s = p.subtasks[i];
    const label = `impl ${i + 1}/${p.subtasks.length}`;
    ctx.log.info(`${label} · "${s.title}" (${s.difficulty} → ${IMPLEMENTER[s.difficulty]})`);
    const { r, tier, changed } = await workStep(ctx, label, IMPLEMENTER[s.difficulty], implementPrompt(ctx, p, i), `nona: #${ctx.issue.number} ${s.title}`);
    s.doneBy = tier;
    s.summary = r.text;
    if (!r.ok) throw new Error(`Step ${i + 1} "${s.title}" failed: ${r.text}`);
    if (!changed && !verifiedNoChange(s) && !needsHostedEvidence(s)) {
      const warning = `Step ${i + 1} produced no change and no verification marker. Check this step before marking the PR ready.`;
      ctx.log.warn(warning);
      incomplete.push(warning);
    }
  }
  return incomplete;
}

// ---- 3. review ------------------------------------------------------------------------------

interface Review {
  hostedEvidence?: string;
  approved: boolean;
  reviewedHead?: string;
  summary: string;
  findings: { severity: string; file?: string; comment: string }[];
  by: Tier;
}

function reviewPrompt(ctx: Ctx, p: Plan): string {
  return `You are a senior code reviewer. Do NOT modify any files.

${issueBlock(ctx.issue)}

The work was planned as:
${p.subtasks.map((s, i) => `${i + 1}. ${s.title}${needsHostedEvidence(s) ? " (hosted results outstanding)" : ""}`).join("\n")}

Review the changes on the current branch: run \`git log --oneline origin/${ctx.ws.base}..HEAD\` and \`git diff origin/${ctx.ws.base}...HEAD\`.
Check: does it fully resolve the issue; correctness and edge cases; tests; no unrelated changes; consistency with the codebase.

Reply with ONLY a JSON object in a \`\`\`json block:
{"verdict": "approve|request_changes", "summary": "2-4 sentences", "findings": [{"severity": "blocking|minor", "file": "path", "comment": "what is wrong and how to fix it"}]}
Use "request_changes" only if there is at least one blocking finding.
${isNonaTarget(config.repo) ? `Review the code for publication. Ordinary automated PR checks run after publication.
If the code and measurement tooling are approved and the ONLY remaining requirement is collecting
and documenting hosted evidence unavailable before publication, use verdict "approve_for_ci"
with no blocking findings and an additional "hostedEvidence" string naming the workflow and
exact results still required. This allows a PR for review with automatic merge held by a hosted
evidence marker. Never use this for missing implementation,
missing coverage, failed checks, known defects, local test failures or missing workflow tooling.` : ""}`;
}

async function review(ctx: Ctx, p: Plan, round: number): Promise<Review> {
  const label = `review ${round}`;
  const head = await workspaceHead(ctx.ws);
  const { r, tier } = await step(ctx, label, REVIEWERS, reviewPrompt(ctx, p), { readOnly: true, maxTurns: 40 }, head);
  const j = responseJson(r);
  const findings = j?.findings;
  const valid = typeof j?.summary === "string" && j.summary.trim() &&
    Array.isArray(findings) && findings.every((f: any) => f && ["minor", "blocking"].includes(f.severity) &&
      typeof f.comment === "string" && f.comment.trim() && (f.file === undefined || typeof f.file === "string"));
  const blocking = valid && findings.some((f: any) => f.severity === "blocking");
  if (valid && !blocking && isNonaTarget(config.repo) && j.verdict === "approve_for_ci" &&
      typeof j.hostedEvidence === "string" && j.hostedEvidence.trim()) {
    ctx.log.info(label + " · code approved for hosted evidence only");
    return { approved: false, hostedEvidence: j.hostedEvidence.trim(), reviewedHead: head, summary: j.summary, findings, by: tier };
  }
  if (!valid || j.verdict !== (blocking ? "request_changes" : "approve")) {
    ctx.log.warn(`${label} · missing a valid completed review; keeping the work in draft`);
    return { approved: false, summary: "Review unavailable or inconsistent. " + r.text.trim().slice(0, 2000), findings: [], by: tier };
  }
  const approved = j.verdict === "approve";
  ctx.log.info(`${label} · ${tier}: ${approved ? "APPROVED" : `changes requested (${findings.length} findings)`}`);
  return { approved, reviewedHead: approved ? head : undefined, summary: j.summary, findings, by: tier };
}

async function fix(ctx: Ctx, rv: Review, round: number): Promise<boolean> {
  const list = rv.findings
    .map((f) => `- [${f.severity}] ${f.file ? f.file + ": " : ""}${f.comment}`)
    .join("\n");
  const prompt = `A reviewer requested changes on the current branch for this issue in ${config.repo}.

${issueBlock(ctx.issue)}

Review summary: ${rv.summary}
Findings:
${list}

Fix every blocking finding (and minor ones when cheap). Run the relevant tests. Finish with a short summary.`;
  const { r, changed } = await workStep(ctx, `fix ${round}`, FIXER, prompt, `nona: #${ctx.issue.number} address review (round ${round})`);
  if (!r.ok) throw new Error(`Fixing review findings failed: ${r.text}`);
  return changed;
}

function reviewBlock(rv: Review, rounds: number): string {
  if (rv.hostedEvidence) return "Code approved for hosted validation only. Final review required before merge.\n\n" +
    rv.hostedEvidence + "\n\n" + rv.summary;
  const head = rv.approved
    ? `✅ Approved by **${rv.by}**${rounds > 1 ? ` after ${rounds} rounds` : ""}`
    : `⚠️ **${rv.by}** did not approve publication after ${rounds} review round(s)`;
  const findings = rv.findings.length
    ? "\n\n" + rv.findings.map((f) => `- **${f.severity}** ${f.file ? `\`${f.file}\` ` : ""}${f.comment}`).join("\n")
    : "";
  return `${head}\n\n${rv.summary}${findings}`;
}

// Agent reports may link to the absolute checkout on the worker's machine.
// Only rewrite references rooted in this workspace, never arbitrary URLs.
function reportPaths(text: string, dir: string): string {
  const windows = /^[a-z]:[\\/]/i.test(dir);
  if (!windows && !dir.startsWith("/")) return text;
  const root = dir.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!root || /^[a-z]:$/i.test(root)) return text;
  const escape = (path: string) => path.replace(/[.*+?^$|{}()[\]\\]/g, "\\$&").replaceAll("/", "[\\\\/]");
  const roots = [...new Set([root, encodeURI(root)])].map(escape).join("|");
  const prefix = "(?<![\\w./:\\\\-])(?:file://)?" + (windows ? "/?" : "") + "(?:" + roots + ")";
  const flags = windows ? "gi" : "g";
  const link = new RegExp("\\]\\(" + prefix + "[\\\\/]([^\\s)]+)\\)", flags);
  const absolute = new RegExp(prefix + "(?=[\\\\/\\s)`'\"]|$)", flags);
  return text.replace(link, (_, path: string) => {
    const relative = path.replaceAll("\\", "/").replace(/:(\d+)(?::\d+)?$/, "#L$1");
    return "](./" + relative + ")";
  }).replace(absolute, ".");
}

// ---- whole pipeline -------------------------------------------------------------------------

export async function runPipeline(issue: gh.Issue, ws: Workspace, mode: AuthMode, signal: AbortSignal, log: IssueLog,
  beforeWrite?: () => Promise<void>, ahead = false, timing?: Ctx["timing"]): Promise<Outcome> {
  const ctx: Ctx = { issue, ws, mode, signal, log, beforeWrite, ahead, timing, reviewRequired: false };
  if (ws.resumed) {
    ctx.prior = await priorWork(ws);
    log.info(`resume · branch already has work from an interrupted run:\n${ctx.prior}`);
  }

  const p = await plan(ctx);
  let resumeNote = "";
  if (p.priorWork === "continue") {
    log.info("resume · continuing on top of the earlier commits");
    resumeNote = "_Continuing an interrupted earlier attempt; its commits are kept._";
  }
  log.info(`plan · ${p.complexity}, ${p.subtasks.length} step(s): ${p.subtasks.map((s) => `${s.difficulty}→${IMPLEMENTER[s.difficulty]}`).join(", ") || "nothing left to do"}`);
  await beforeWrite?.();
  await gh.comment(issue, reportPaths(`🤖 nona plan\n\n${resumeNote ? resumeNote + "\n\n" : ""}${planTable(p)}`, ws.dir)).catch(() => {});

  // A resumed plan can have no local steps when only a hosted run remains.
  // Always review the retained diff before publishing it in that case.
  ctx.reviewRequired = (isNonaTarget(config.repo) && ws.resumed && !p.subtasks.length) ||
    config.review === "all" || (config.review === "complex" &&
    (p.complexity === "complex" || !!issue.labels?.some(label => label.name === "complex")));
  if (ctx.reviewRequired) await gh.holdPRForReview(ws.branch, ws.base, beforeWrite);
  const incomplete = await implement(ctx, p);
  const pendingEvidence = p.subtasks.some(needsHostedEvidence);
  const reportedNoChange = p.subtasks.length > 0 && p.subtasks.every(verifiedNoChange);
  if (isNonaTarget(config.repo) && !reportedNoChange && !(await git.changedFiles(ws)).length)
    throw new Error("No implementation diff after planned work. Review skipped and workspace retained.");

  let rv: Review | undefined;
  let rounds = 0;
  if (ctx.reviewRequired) {
    for (rounds = 1; ; rounds++) {
      rv = await review(ctx, p, rounds);
      if (rv.approved || rv.hostedEvidence || !rv.findings.length || rounds > config.reviewRounds) break;
      if (!await fix(ctx, rv, rounds)) {
        log.warn("Fixer left the same commit under review. Keeping blocking findings and draft status.");
        break;
      }
    }
  } else {
    log.info(`review · skipped (${p.complexity})`);
  }

  if (pendingEvidence && !rv?.hostedEvidence)
    incomplete.push("Hosted measurement outstanding. Publication requires explicit approval for CI.");
  const summaries = p.subtasks
    .map((s, i) => `### ${i + 1}. ${s.title} — ${s.doneBy}\n\n${(s.summary ?? "").trim()}`)
    .join("\n\n");
  const body = [
    "## Plan", ...(resumeNote ? [resumeNote] : []), planTable(p),
    "## Changes", summaries,
    ...(incomplete.length ? ["## Incomplete steps", ...incomplete] : []),
    ...(rv ? ["## Review", reviewBlock(rv, rounds)] : []),
  ].join("\n\n");
  const noChangesNeeded = (!rv || rv.approved) && reportedNoChange;
  // A hosted handoff cannot turn an incomplete implementation into a ready PR.
  const hostedEvidence = !incomplete.length && rv?.hostedEvidence ? reportPaths(rv.hostedEvidence, ws.dir) : undefined;
  const report = reportPaths(body.replaceAll(NO_CHANGES, "").replaceAll(HOSTED_REQUIRED, "").trim(), ws.dir);
  const reasons = [...incomplete];
  if (rv && !rv.approved && !hostedEvidence) reasons.push(reviewBlock(rv, rounds));
  return { body: hostedEvidence ? "<!-- nona-hosted-evidence -->\n" + report : report,
    hostedEvidence, draft: incomplete.length > 0 || (!!rv && !rv.approved), reviewedHead: rv?.reviewedHead,
    reviewFailure: reportPaths(reasons.join("\n\n"), ws.dir) || undefined, noChangesNeeded };
}
