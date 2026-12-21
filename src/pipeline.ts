import { isNonaTarget } from "./nona-target.js";
import { runAgent, type AgentResult, type AuthMode } from "./agent.js";
import { AgentCleanupError } from "./agent-process.js";
import { config } from "./config.js";
import { commitAll, discardChanges, priorWork, workspaceHead, type Workspace } from "./git.js";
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
  body: string;
  draft: boolean;
  /** Exact implementation commit approved by the required reviewer. */
  reviewedHead?: string;
  /** Every step reported that nothing had to change (e.g. a verification task that passed). */
  noChangesNeeded: boolean;
}

const NO_CHANGES = "NONA_RESULT: no-changes-needed";

interface Ctx {
  issue: gh.Issue;
  ws: Workspace;
  mode: AuthMode;
  signal: AbortSignal;
  log: IssueLog;
  beforeWrite?: () => Promise<void>;
  reviewRequired: boolean;
  /** Commits an interrupted earlier run left on the branch (git log + diffstat), if any. */
  prior?: string;
}

// ---- running a step with model fallback -----------------------------------------------------

async function step(
  ctx: Ctx, label: string, tiers: Tier[], prompt: string, opts: { readOnly?: boolean; maxTurns?: number } = {},
  reviewedHead?: string,
): Promise<{ r: AgentResult; tier: Tier }> {
  const chain = tiers.filter(isAvailable);
  if (chain.length === 0) chain.push(tiers[tiers.length - 1]);
  for (let i = 0; i < chain.length; i++) {
    const tier = chain[i];
    await ctx.beforeWrite?.();
    setPhase(ctx.issue.number, label, tier);
    const r = await runAgent({
      issue: ctx.issue.number, log: ctx.log, label, prompt,
      cwd: ctx.ws.dir, model: MODEL[tier], mode: ctx.mode, signal: ctx.signal, ...opts,
    });
    if (r.error === "cleanup_failed") throw new AgentCleanupError(r.text);
    if (ctx.signal.aborted) throw new Error("harness shutting down");
    await ctx.beforeWrite?.();
    if (reviewedHead !== undefined && await workspaceHead(ctx.ws) !== reviewedHead)
      throw new Error("Review HEAD changed during the reviewer run; workspace retained for coordinator intervention.");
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

function extractJson(text: string): any | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]).reverse();
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a >= 0 && b > a) blocks.push(text.slice(a, b + 1));
  for (const c of blocks) {
    try {
      return JSON.parse(c);
    } catch {
      /* next candidate */
    }
  }
  return null;
}

/** Keeps agents from saturating the machine (full test suites can spawn a process per CPU core). */
function resourceRules(): string {
  const n = config.testConcurrency;
  const lines = [
    "- This machine is shared with a person using it. Keep CPU and memory use low.",
    `- Limit parallelism of anything you run to ${n}: e.g. \`node --test --test-concurrency=${n} …\`, \`jest -w ${n}\`, \`vitest --maxWorkers=${n}\`, \`pytest -n ${n}\`, \`make -j${n}\`.`,
    "- Never start two heavy commands at once, and do not leave background processes running when you finish.",
    "- Stay inside this checkout: never create links or junctions to, install into, or modify files outside the current directory (in particular the harness's own node_modules). If node_modules is missing, run `npm ci` here.",
    "- Stay on the branch that is checked out: do not create, rename or switch git branches. The harness names, pushes and opens the pull request for this branch itself.",
  ];
  if (config.testPolicy === "targeted") {
    lines.push(
      "- Run only the tests relevant to your change (specific test files). Do NOT run the whole test suite (e.g. `npm test`, `npm run check`) — CI runs it on the pull request.",
    );
  }
  lines.push("- Follow the repository's AGENTS.md / CLAUDE.md if present, except where it conflicts with these limits.");
  return lines.join("\n");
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

Reply with ONLY a JSON object in a \`\`\`json block:
{"complexity": "simple|moderate|complex", "rationale": "1-2 sentences",${ctx.prior ? ' "prior_work": "continue|redo",' : ""} "subtasks": [{"title": "short", "instructions": "precise, self-contained: what to change, which files, how to verify", "difficulty": "trivial|standard|hard"}]}`;
}

function normalizePlan(raw: any, by: Tier, resumed = false): Plan | null {
  if (resumed && raw?.prior_work === "redo")
    throw new Error("Planner requested a redo. Prior commits and PR preserved for coordinator intervention.");
  if (!raw || !Array.isArray(raw.subtasks)) return null;
  const priorWork = resumed ? "continue" : undefined;
  if (raw.subtasks.length === 0 && priorWork !== "continue") return null;
  const diffs: Difficulty[] = ["trivial", "standard", "hard"];
  const subtasks: Subtask[] = raw.subtasks.slice(0, config.maxSubtasks).map((s: any, i: number) => ({
    title: String(s?.title ?? `Step ${i + 1}`).slice(0, 200),
    instructions: String(s?.instructions ?? s?.description ?? ""),
    difficulty: diffs.includes(s?.difficulty) ? s.difficulty : "standard",
  }));
  let complexity: Plan["complexity"] = ["simple", "moderate", "complex"].includes(raw.complexity) ? raw.complexity : "moderate";
  if (subtasks.some((s) => s.difficulty === "hard")) complexity = "complex";
  return { complexity, rationale: String(raw.rationale ?? ""), subtasks, plannedBy: by, priorWork };
}

async function plan(ctx: Ctx): Promise<Plan> {
  const triage = await step(ctx, "triage", [TRIAGE], plannerPrompt(ctx, false), { readOnly: true, maxTurns: 30 });
  let p = normalizePlan(extractJson(triage.r.text), triage.tier, ctx.ws.resumed);
  await discardChanges(ctx.ws);
  if (!p) ctx.log.warn("triage · could not parse a plan from the answer");

  if (!p || p.complexity === "complex") {
    ctx.log.info(`${p ? "triage says complex" : "no usable triage"} → deep planning with ${DEEP_PLANNER}`);
    const deep = await step(ctx, "plan", [DEEP_PLANNER], plannerPrompt(ctx, true), { readOnly: true, maxTurns: 40 });
    const p2 = normalizePlan(extractJson(deep.r.text), deep.tier, ctx.ws.resumed);
    await discardChanges(ctx.ws);
    if (!p2) ctx.log.warn("plan · could not parse a plan from the answer");
    p = p2 ?? p;
  }
  return p ?? {
    complexity: "moderate",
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
- Commit your work with a clear message. Do NOT push and do NOT open a PR.
- Finish with a short summary of what you changed (mention which tests you ran).
- If your step turns out to need no change to the repository at all (e.g. a check that already passes), commit nothing, explain the evidence in your summary, and end it with the line \`${NO_CHANGES}\`.
${resourceRules()}`;
}

const ranOut = (r: AgentResult) => !r.ok && (r.timedOut || /error_max_turns/.test(r.text));

async function saveProgress(ctx: Ctx, message: string): Promise<void> {
  await ctx.beforeWrite?.();
  await commitAll(ctx.ws, message, ctx.beforeWrite);
  // A resumed branch can already feed a ready PR. Keep unreviewed commits local.
  if (ctx.reviewRequired) return;
  // Keep intermediate commits local while an existing Nona PR could trigger
  // another matrix. Final publication still verifies labels and the exact head.
  if (isNonaTarget(config.repo) && await gh.findOpenPR(ctx.ws.branch, ctx.ws.base)) return;
  await publishProgress(ctx.issue, ctx.ws, ctx.beforeWrite);
}

/**
 * Run a work step; if the agent runs out of turns or time, keep what it did (commit + push) and let
 * a fresh agent continue from there, up to NONA_STEP_CONTINUATIONS times.
 */
async function workStep(ctx: Ctx, label: string, tier: Tier, prompt: string, commitMsg: string): Promise<{ r: AgentResult; tier: Tier }> {
  let res = await step(ctx, label, [tier], prompt);
  for (let k = 1; ranOut(res.r) && k <= config.stepContinuations; k++) {
    await saveProgress(ctx, `${commitMsg} (partial)`);
    ctx.log.warn(`${label} · ran out of ${res.r.timedOut ? "time" : "turns"} → continuation ${k}/${config.stepContinuations}`);
    res = await step(ctx, `${label} cont ${k}`, [tier], `${prompt}

IMPORTANT: a previous agent worked on exactly this and ran out of ${res.r.timedOut ? "time" : "turns"}. Its partial work is committed on this branch (see \`git log -p origin/${ctx.ws.base}..HEAD\` and \`git status\`). Continue from where it stopped: do not redo finished parts, finish the rest, verify, commit. Be economical with turns — avoid re-reading large files you do not need.`);
  }
  return res;
}

async function implement(ctx: Ctx, p: Plan): Promise<void> {
  for (let i = 0; i < p.subtasks.length; i++) {
    const s = p.subtasks[i];
    const label = `impl ${i + 1}/${p.subtasks.length}`;
    ctx.log.info(`${label} · "${s.title}" (${s.difficulty} → ${IMPLEMENTER[s.difficulty]})`);
    const { r, tier } = await workStep(ctx, label, IMPLEMENTER[s.difficulty], implementPrompt(ctx, p, i), `nona: #${ctx.issue.number} ${s.title}`);
    s.doneBy = tier;
    s.summary = r.text;
    if (!r.ok) throw new Error(`Step ${i + 1} "${s.title}" failed: ${r.text}`);
    await saveProgress(ctx, `nona: #${ctx.issue.number} ${s.title}`);
  }
}

// ---- 3. review ------------------------------------------------------------------------------

interface Review {
  approved: boolean;
  reviewedHead?: string;
  summary: string;
  findings: { severity: string; file?: string; comment: string }[];
  by: Tier;
}

function reviewPrompt(ctx: Ctx, p: Plan): string {
  return `You are a senior code reviewer. Do NOT modify any files (you may run tests and builds).

${issueBlock(ctx.issue)}

The work was planned as:
${p.subtasks.map((s, i) => `${i + 1}. ${s.title}`).join("\n")}

Review the changes on the current branch: run \`git log --oneline origin/${ctx.ws.base}..HEAD\` and \`git diff origin/${ctx.ws.base}...HEAD\`.
Check: does it fully resolve the issue; correctness and edge cases; tests; no unrelated changes; consistency with the codebase.
${resourceRules()}

Reply with ONLY a JSON object in a \`\`\`json block:
{"verdict": "approve|request_changes", "summary": "2-4 sentences", "findings": [{"severity": "blocking|minor", "file": "path", "comment": "what is wrong and how to fix it"}]}
Use "request_changes" only if there is at least one blocking finding.`;
}

async function review(ctx: Ctx, p: Plan, round: number): Promise<Review> {
  const label = `review ${round}`;
  const head = await workspaceHead(ctx.ws);
  const { r, tier } = await step(ctx, label, REVIEWERS, reviewPrompt(ctx, p), { readOnly: true, maxTurns: 40 }, head);
  await discardChanges(ctx.ws);
  const text = r.text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  let j;
  try { j = JSON.parse(fenced?.[1] ?? text); } catch { /* invalid review */ }
  const findings = j?.findings;
  const valid = r.ok && !r.error && !r.timedOut && typeof j?.summary === "string" && j.summary.trim() &&
    Array.isArray(findings) && findings.every((f: any) => f && ["minor", "blocking"].includes(f.severity) &&
      typeof f.comment === "string" && f.comment.trim() && (f.file === undefined || typeof f.file === "string"));
  const blocking = valid && findings.some((f: any) => f.severity === "blocking");
  if (!valid || j.verdict !== (blocking ? "request_changes" : "approve")) {
    ctx.log.warn(`${label} · missing a valid completed review; keeping the work in draft`);
    return { approved: false, summary: "Review unavailable or inconsistent. " + text.slice(0, 2000), findings: [], by: tier };
  }
  const approved = j.verdict === "approve";
  ctx.log.info(`${label} · ${tier}: ${approved ? "APPROVED" : `changes requested (${findings.length} findings)`}`);
  return { approved, reviewedHead: approved ? head : undefined, summary: j.summary, findings, by: tier };
}

async function fix(ctx: Ctx, rv: Review, round: number): Promise<void> {
  const list = rv.findings
    .map((f) => `- [${f.severity}] ${f.file ? f.file + ": " : ""}${f.comment}`)
    .join("\n");
  const prompt = `A reviewer requested changes on the current branch for this issue in ${config.repo}.

${issueBlock(ctx.issue)}

Review summary: ${rv.summary}
Findings:
${list}

Fix every blocking finding (and minor ones when cheap). Run the relevant tests. Commit with a clear message. Do NOT push or open a PR. Finish with a short summary.
${resourceRules()}`;
  const { r } = await workStep(ctx, `fix ${round}`, FIXER, prompt, `nona: #${ctx.issue.number} address review (round ${round})`);
  if (!r.ok) throw new Error(`Fixing review findings failed: ${r.text}`);
  await saveProgress(ctx, `nona: #${ctx.issue.number} address review (round ${round})`);
}

function reviewBlock(rv: Review, rounds: number): string {
  const head = rv.approved
    ? `✅ Approved by **${rv.by}**${rounds > 1 ? ` after ${rounds} rounds` : ""}`
    : `⚠️ **${rv.by}** still requests changes after ${rounds} rounds — opened as draft`;
  const findings = rv.findings.length
    ? "\n\n" + rv.findings.map((f) => `- **${f.severity}** ${f.file ? `\`${f.file}\` ` : ""}${f.comment}`).join("\n")
    : "";
  return `${head}\n\n${rv.summary}${findings}`;
}

// ---- whole pipeline -------------------------------------------------------------------------

export async function runPipeline(issue: gh.Issue, ws: Workspace, mode: AuthMode, signal: AbortSignal, log: IssueLog,
  beforeWrite?: () => Promise<void>): Promise<Outcome> {
  const ctx: Ctx = { issue, ws, mode, signal, log, beforeWrite, reviewRequired: false };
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
  await gh.comment(issue, `🤖 nona plan\n\n${resumeNote ? resumeNote + "\n\n" : ""}${planTable(p)}`).catch(() => {});

  ctx.reviewRequired = config.review === "all" || (config.review === "complex" &&
    (p.complexity === "complex" || !!issue.labels?.some(label => label.name === "complex")));
  if (ctx.reviewRequired) await gh.holdPRForReview(ws.branch, ws.base, beforeWrite);
  await implement(ctx, p);

  let rv: Review | undefined;
  let rounds = 0;
  if (ctx.reviewRequired) {
    for (rounds = 1; ; rounds++) {
      rv = await review(ctx, p, rounds);
      if (rv.approved || !rv.findings.length || rounds > config.reviewRounds) break;
      await fix(ctx, rv, rounds);
    }
  } else {
    log.info(`review · skipped (${p.complexity})`);
  }

  const summaries = p.subtasks
    .map((s, i) => `### ${i + 1}. ${s.title} — ${s.doneBy}\n\n${(s.summary ?? "").trim()}`)
    .join("\n\n");
  const body = [
    "## Plan", ...(resumeNote ? [resumeNote] : []), planTable(p),
    "## Changes", summaries,
    ...(rv ? ["## Review", reviewBlock(rv, rounds)] : []),
  ].join("\n\n");
  const noChangesNeeded = (!rv || rv.approved) && p.subtasks.length > 0 &&
    p.subtasks.every((s) => s.summary?.trimEnd().split(/\r?\n/).at(-1) === NO_CHANGES);
  return { body: body.replaceAll(NO_CHANGES, "").trim(), draft: !!rv && !rv.approved, reviewedHead: rv?.reviewedHead, noChangesNeeded };
}
