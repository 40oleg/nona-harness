import { hostname } from "node:os";
import { config, labels } from "./config.js";
import { sh } from "./sh.js";

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels?: { name: string }[];
  milestone?: { number: number; title: string } | null;
  author?: { login: string };
  state?: string;
  assignees?: { login: string }[];
}

const ISSUE_FIELDS = "number,title,body,url,labels,milestone,author,assignees";

/** GitHub calls never take minutes; a hung one (dropped connection) is killed and retried next poll. */
const gh = (...args: string[]) => sh("gh", args, undefined, 3 * 60_000);

/** Bounded REST boundary for the maintenance protocol; never uses the status ID cache. */
export async function maintenanceAPI(...args: string[]): Promise<any> {
  return JSON.parse(await gh("api", ...args));
}

/** Open issues with the harness label that nobody is working on yet. */
export async function listFreeIssues(): Promise<Issue[]> {
  const search = [
    `label:"${config.label}"`,
    `-label:"${labels.wip}"`,
    `-label:"${labels.done}"`,
    `-label:"${labels.failed}"`,
    ...(config.claimLabel ? [`-label:"${config.claimLabel}"`] : []),
    "no:assignee",
    // oldest first and no small cap: with a long queue the newest issues used to push the current
    // version's issues out of the list, and the harness sat idle
    "sort:created-asc",
  ].join(" ");
  const out = await gh(
    "issue", "list", "-R", config.repo,
    "--state", "open", "--search", search,
    "--json", ISSUE_FIELDS, "--limit", "1000",
  );
  const issues = JSON.parse(out || "[]") as Issue[];
  return issues.sort((a, b) => a.number - b.number);
}

/** Open issues still marked as in progress (left behind by a crashed / killed harness). */
export async function listWip(): Promise<Issue[]> {
  const out = await gh(
    "issue", "list", "-R", config.repo, "--state", "open", "--label", labels.wip,
    "--json", "number,title,body,url,milestone", "--limit", "200",
  );
  return JSON.parse(out || "[]") as Issue[];
}

/** Make sure the state labels exist so `--add-label` doesn't fail. */
export async function ensureLabels(): Promise<void> {
  const defs: [string, string][] = [
    [config.label, "0e8a16"],
    [labels.wip, "fbca04"],
    [labels.done, "1d76db"],
    [labels.failed, "d93f0b"],
    [labels.release, "5319e7"],
  ];
  // Runs once at startup: a transient GitHub error (HTTP 5xx, network) here used to
  // abort the whole harness. `--force` makes the call idempotent, so retry it.
  for (const [name, color] of defs) {
    for (let attempt = 1; ; attempt++) {
      try {
        await gh("label", "create", name, "-R", config.repo, "--color", color, "--force");
        break;
      } catch (e: any) {
        const transient = /HTTP 5\d\d|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection reset/i.test(e.message);
        if (!transient || attempt >= 6) throw e;
        await new Promise((r) => setTimeout(r, Math.min(60, 5 * 2 ** (attempt - 1)) * 1000));
      }
    }
  }
}

/** Labels marking an issue as taken (ours + the repo's own claim label, if configured). */
const takenLabels = () => [labels.wip, ...(config.claimLabel ? [config.claimLabel] : [])];
const unclaim = () => takenLabels().flatMap((l) => ["--remove-label", l]);

export async function claim(issue: Issue): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo, ...takenLabels().flatMap((l) => ["--add-label", l]));
  await updateStatus(issue.number, { state: "working", phase: "starting" });
}

// ---- status comment (heartbeat) -------------------------------------------------------------
// One comment per issue, edited in place (edits don't notify watchers). The hidden JSON lets
// operators observe worker metadata; it does not prove ownership or authorize takeover.

const MARKER = "<!-- nona-status ";
const statusIds = new Map<number, number>();

export interface Status {
  state: "working" | "done" | "failed" | "released";
  phase: string;
  ts?: string;
  host?: string;
  pid?: number;
  startedAt?: string;
  note?: string;
}

async function findStatusComment(issueNumber: number): Promise<{ id: number; body: string } | null> {
  const out = await gh("api", "--paginate", `repos/${config.repo}/issues/${issueNumber}/comments?per_page=100`,
    "--jq", `.[] | select(.body | contains("${MARKER.trim()}")) | {id, body}`);
  const lines = out.split("\n").filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
}

export async function readStatus(issueNumber: number): Promise<Status | null> {
  const c = await findStatusComment(issueNumber);
  if (!c) return null;
  statusIds.set(issueNumber, c.id);
  const m = c.body.match(/<!-- nona-status (\{.*?\}) -->/s);
  try {
    return m ? (JSON.parse(m[1]) as Status) : null;
  } catch {
    return null;
  }
}

export async function updateStatus(issueNumber: number, st: Status): Promise<void> {
  const now = new Date();
  const full: Status = { ...st, ts: now.toISOString(), host: hostname(), pid: process.pid };
  const icon = { working: "⏳", done: "✅", failed: "❌", released: "⏸️" }[st.state];
  const body = [
    `${icon} **nona status: ${st.state}**`,
    "",
    `- phase: ${st.phase}`,
    `- host: \`${full.host}\` (pid ${full.pid})`,
    ...(st.startedAt ? [`- started: ${st.startedAt}`] : []),
    `- last update: ${now.toISOString().replace("T", " ").slice(0, 16)} UTC` +
      (st.state === "working" ? ` — refreshed every ${config.ghHeartbeatMin} min; recovery requires explicit operator ownership verification; no automatic takeover` : ""),
    ...(st.note ? ["", st.note] : []),
    "",
    `${MARKER}${JSON.stringify(full)} -->`,
  ].join("\n");
  let id = statusIds.get(issueNumber);
  if (id === undefined) id = (await findStatusComment(issueNumber))?.id;
  if (id !== undefined) {
    await gh("api", "-X", "PATCH", `repos/${config.repo}/issues/comments/${id}`, "-f", `body=${body}`);
    statusIds.set(issueNumber, id);
  } else {
    const created = await gh("api", "-X", "POST", `repos/${config.repo}/issues/${issueNumber}/comments`, "-f", `body=${body}`, "--jq", ".id");
    statusIds.set(issueNumber, Number(created));
  }
}

/** URL of an open PR from this branch, if a previous run already opened one. */
export async function findOpenPR(branch: string): Promise<string | null> {
  const out = await gh("pr", "list", "-R", config.repo, "--head", branch, "--state", "open", "--json", "url", "--jq", ".[0].url // empty");
  return out || null;
}

export async function markDone(issue: Issue, prUrl: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo,
    ...unclaim(), "--add-label", labels.done);
  await updateStatus(issue.number, { state: "done", phase: "finished", note: `PR: ${prUrl}` }).catch(() => {});
  await comment(issue, `🤖 nona opened ${prUrl}`);
}

export async function markFailed(issue: Issue, reason: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo,
    ...unclaim(), "--add-label", labels.failed);
  await updateStatus(issue.number, { state: "failed", phase: "finished" }).catch(() => {});
  await comment(issue, `🤖 nona could not solve this.\n\n\`\`\`\n${reason.slice(0, 3000)}\n\`\`\``);
}

/** Close an issue that needed no code change (verified), with the agents' report. */
export async function closeVerified(issue: Issue, report: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo,
    ...unclaim(), "--add-label", labels.done);
  await updateStatus(issue.number, { state: "done", phase: "verified — no changes needed" }).catch(() => {});
  await gh("issue", "close", String(issue.number), "-R", config.repo, "--reason", "completed",
    "--comment", `🤖 nona verified this; no changes were needed.\n\n${report}`.slice(0, 60000));
}

/** Put the issue back in the queue (harness stopped, credits or limits ran out, takeover). */
export async function release(issue: Issue, note?: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo, ...unclaim());
  await updateStatus(issue.number, { state: "released", phase: "back in queue", note }).catch(() => {});
}

export async function comment(issue: Issue, body: string): Promise<void> {
  await gh("issue", "comment", String(issue.number), "-R", config.repo, "--body", body);
}

export async function defaultBranch(): Promise<string> {
  return gh("repo", "view", config.repo, "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name");
}

/** Labels a pull request takes over from its issue (AGENTS.md: the PR has its issue's type label). */
const PR_LABELS = new Set(["bug", "enhancement", "documentation", "complex"]);

/**
 * CI labels a pull request needs (AGENTS.md, #353, #372): `full-ci` when it touches code
 * generation or runtime of a target other than linux-x64/win32-x64, the loaders, self-hosting
 * or packaging, or when its issue asks for the label; `gc-stress` when it touches the collector,
 * allocation or GC roots, or its issue asks for it. Shared emitted runtime and module preludes
 * require both labels on every target. Without them the platform suites never run on the PR
 * and a fix for a red `main` merges untested.
 */
export function ciLabels(issue: Issue, files: string[]): string[] {
  const text = `${issue.title}\n${issue.body ?? ""}`;
  const requested = new Set<string>();
  const name = "[a-z][a-z0-9_:-]*";
  const list = `${name}(?:\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)${name})*`;
  const declaration = new RegExp(`^(?:required\\s+(?:(?:pr|ci)\\s+)?labels?\\s*(?::|=|are\\b)?\\s*(${list})|(?:apply|add|include|use)\\s+required\\s+(${list})\\s+(?:(?:pr|ci)\\s+)?labels?\\b)`, "i");
  // Recognize affirmative declarations at a clause/bullet boundary, not arbitrary
  // mentions elsewhere in prose. Limit each parse to a short requirement clause.
  for (const statement of text.split(/[\r\n.!?;]/)) {
    const clause = statement.trim().replace(/^[-*]\s+/, "").slice(0, 240);
    if (/\b(?:optional|not required|not needed|do not|don't)\b/i.test(clause)) continue;
    const match = declaration.exec(clause);
    for (const label of (match?.[1] ?? match?.[2] ?? "").toLowerCase().match(/[a-z][a-z0-9_:-]*/g) ?? [])
      requested.add(label);
  }
  const asks = (label: string) => requested.has(label) || new RegExp("`" + label + "`|\\b" + label + " label", "i").test(text);
  const fullCi = /^(src\/backend\/(arm64|bsd|darwin|macho)\/|src\/.*loader|scripts\/(bootstrap-selfhost|verify-selfhost|native-cli-smoke|package-native-cli)|tests\/selfhost-|\.github\/workflows\/(self-hosting|native-platforms|release)\.yml|package(-lock)?\.json$)/;
  const gcStress = /^src\/runtime\/(gc|memory|heap-layout|roots?|alloc[a-z-]*)\.ts$/;
  const sharedRuntime = files.some((f) => /^src\/(lib\/(runtime|modules)|runtime)\//.test(f));
  const out: string[] = [];
  if (sharedRuntime || asks("full-ci") || files.some((f) => fullCi.test(f))) out.push("full-ci");
  if (sharedRuntime || asks("gc-stress") || files.some((f) => gcStress.test(f))) out.push("gc-stress");
  return out;
}

async function readPRMetadata(prUrl: string): Promise<any> {
  const metadata = JSON.parse(await gh("pr", "view", prUrl, "-R", config.repo, "--json", "labels,milestone,headRefOid"));
  if (!Array.isArray(metadata.labels)) throw new Error(`Invalid PR label metadata for ${prUrl}`);
  return metadata;
}

async function verifyPRLabels(prUrl: string, required: string[], milestone?: string): Promise<any> {
  const metadata = await readPRMetadata(prUrl);
  const names = new Set(metadata.labels.map((label: any) => label.name));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length) throw new Error(`PR is missing required labels: ${missing.join(", ")}`);
  if (milestone && metadata.milestone?.title !== milestone)
    throw new Error(`PR is missing required milestone ${milestone}`);
  return metadata;
}

/** CI labels are a publication requirement: failed edits or missing read-back evidence stop a push. */
export async function addPRLabels(prUrl: string, add: string[]): Promise<{ added: boolean; headSha?: string }> {
  if (add.length === 0) return { added: false };
  const url = new URL(prUrl);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password ||
    url.search || url.hash || !match || `${match[1]}/${match[2]}`.toLowerCase() !== config.repo.toLowerCase() ||
    !Number.isSafeInteger(Number(match[3])))
    throw new Error(`Invalid PR URL for ${config.repo}: ${prUrl}`);
  const before = await readPRMetadata(prUrl);
  const present = new Set(before.labels.map((label: any) => label.name));
  const missing = add.filter((name) => !present.has(name));
  const added = missing.length > 0;
  // gh pr edit queries organization metadata even for a label-only change.
  // The repository-scoped REST endpoint needs no read:org token permission.
  if (added) await gh("api", "-X", "POST", `repos/${config.repo}/issues/${match[3]}/labels`,
    ...missing.flatMap((name) => ["-f", `labels[]=${name}`]));
  const after = await verifyPRLabels(prUrl, add);
  if (!/^[a-f\d]{40}$/i.test(after.headRefOid ?? ""))
    throw new Error(`Invalid PR head SHA after repairing labels for ${prUrl}`);
  return { added, headSha: after.headRefOid };
}

export async function openPR(issue: Issue, branch: string, base: string, body: string, draft = false, extraLabels: string[] = []): Promise<string> {
  // the PR takes the type label and the milestone (version) of its issue
  const prLabels = [...(issue.labels ?? []).map((l) => l.name).filter((l) => PR_LABELS.has(l)), ...extraLabels];
  const milestone = issue.milestone?.title;
  const url = await gh(
    "pr", "create", "-R", config.repo,
    "--head", branch, "--base", base,
    "--title", `[nona] ${issue.title}`,
    "--body", `Closes #${issue.number}\n\n${body}`.slice(0, 60000),
    ...prLabels.flatMap((l) => ["--label", l]),
    ...(milestone ? ["--milestone", milestone] : []),
    ...(draft ? ["--draft"] : []),
  );
  await verifyPRLabels(url, prLabels, milestone);
  return url;
}

// ---- versions (milestones), PRs, releases ----------------------------------------------------

export async function getIssue(n: number): Promise<Issue & { state: string }> {
  return JSON.parse(await gh("issue", "view", String(n), "-R", config.repo, "--json", ISSUE_FIELDS + ",state"));
}

export interface Milestone {
  number: number;
  title: string;
  state: string;
  open_issues: number;
  closed_issues: number;
}

export async function listMilestones(state: "open" | "all" = "open"): Promise<Milestone[]> {
  return JSON.parse(await gh("api", `repos/${config.repo}/milestones?state=${state}&per_page=100`));
}

export async function createMilestone(title: string): Promise<Milestone> {
  return JSON.parse(await gh("api", "-X", "POST", `repos/${config.repo}/milestones`, "-f", `title=${title}`));
}

export async function closeMilestone(number: number): Promise<void> {
  await gh("api", "-X", "PATCH", `repos/${config.repo}/milestones/${number}`, "-f", "state=closed");
}

export async function setMilestone(issueNumber: number, title: string): Promise<void> {
  await gh("issue", "edit", String(issueNumber), "-R", config.repo, "--milestone", title);
}

export interface IssueMeta {
  number: number;
  title: string;
  author: string;
  assignees: string[];
  labels: string[];
  updatedAt: number;
  isPR: boolean;
}

export async function issueMeta(n: number): Promise<IssueMeta> {
  const i = JSON.parse(await gh("api", `repos/${config.repo}/issues/${n}`));
  return {
    number: i.number,
    title: i.title,
    author: String(i.user?.login ?? "").toLowerCase(),
    assignees: (i.assignees ?? []).map((a: any) => String(a.login).toLowerCase()),
    labels: (i.labels ?? []).map((l: any) => l.name),
    updatedAt: Date.parse(i.updated_at),
    isPR: !!i.pull_request,
  };
}

/** Last activity on an issue's open linked PRs (a claimed issue whose PR still moves is not stale). */
export async function lastPRActivity(n: number): Promise<number> {
  const out = await gh("pr", "list", "-R", config.repo, "--state", "open", "--search", `${n} in:body`, "--json", "updatedAt,body", "--limit", "20");
  const prs = JSON.parse(out || "[]") as { updatedAt: string; body: string }[];
  const re = new RegExp(`(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+#${n}\\b`, "i");
  return Math.max(0, ...prs.filter((p) => re.test(p.body ?? "")).map((p) => Date.parse(p.updatedAt)));
}

export async function addLabel(issueNumber: number, label: string): Promise<void> {
  await gh("issue", "edit", String(issueNumber), "-R", config.repo, "--add-label", label);
}

export interface MilestoneIssue {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  labels: { name: string }[];
  /** ISO time the issue was opened. */
  createdAt: string;
}

/**
 * Issues (not PRs) of a version, open and closed. Read with the REST issues API by milestone number:
 * `gh issue list --milestone` now and then came back empty for a version that still had open issues,
 * and the harness then took the next version as the current one and started its issues.
 */
export async function issuesInMilestone(title: string): Promise<MilestoneIssue[]> {
  const ms =
    (await listMilestones("open")).find((m) => m.title === title) ??
    (await listMilestones("all")).find((m) => m.title === title);
  if (!ms) throw new Error(`Requested milestone ${title} is unavailable; cannot verify its issues`);
  const out = await gh(
    "api", "--paginate", `repos/${config.repo}/issues?milestone=${ms.number}&state=all&per_page=100`,
    "--jq", ".[] | select(.pull_request == null) | {number, title, state: (.state | ascii_upcase), labels: [.labels[] | {name}], createdAt: .created_at}",
  );
  const issues = out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as MilestoneIssue);
  if (issues.length === 0 && (ms.open_issues !== 0 || ms.closed_issues !== 0))
    throw new Error(`Milestone ${title} returned no issues without verified zero counters`);
  return issues;
}

/** REST issues include PRs; counters and issue-only lists cannot prove there is no open member. */
export async function milestoneHasNoOpenMembers(number: number): Promise<boolean> {
  const members = JSON.parse(await gh("api", `repos/${config.repo}/issues?milestone=${number}&state=open&per_page=1`));
  if (!Array.isArray(members)) throw new Error(`Invalid open milestone member metadata for ${number}`);
  return members.length === 0;
}

function requiredIssueTypes(issueLabels: string[]): string[] {
  const types = new Set(["bug", "enhancement", "documentation"]);
  const requiredTypes = [...new Set(issueLabels.filter((name) => types.has(name)))];
  if (requiredTypes.length > 1 || (config.repo.toLowerCase() === "40oleg/nona" && requiredTypes.length !== 1))
    throw new Error("Created issue requires exactly one type for Nona and no contradictory required types");
  return requiredTypes;
}

export async function createIssue(title: string, body: string, issueLabels: string[], milestone?: string): Promise<number> {
  requiredIssueTypes(issueLabels);
  const url = await gh("issue", "create", "-R", config.repo, "--title", title, "--body", body,
    ...issueLabels.flatMap((l) => ["--label", l]), ...(milestone ? ["--milestone", milestone] : []));
  const number = Number(url.split("/").pop());
  await ensureIssueMetadata(number, issueLabels, milestone, "create");
  return number;
}

/** Read back and repair required metadata before creation or release dispatch can succeed. */
export async function ensureIssueMetadata(number: number, issueLabels: string[], milestone?: string,
  mode: "create" | "dispatch" = "create"): Promise<void> {
  const types = new Set(["bug", "enhancement", "documentation"]);
  const requiredTypes = requiredIssueTypes(issueLabels);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid newly created issue number");
  const endpoint = `repos/${config.repo}/issues/${number}`;
  const read = async () => {
    const issue = JSON.parse(await gh("api", endpoint));
    if (issue?.number !== number || !Array.isArray(issue.labels) ||
      !issue.labels.every((label: any) => typeof label?.name === "string" && label.name.length > 0))
      throw new Error(`Invalid created issue metadata for #${number}`);
    if (milestone && issue.milestone != null && issue.milestone.title !== milestone)
      throw new Error(`Issue #${number} milestone changed; preserving the owner's selection`);
    if (mode === "dispatch") {
      const names = new Set(issue.labels.map((label: any) => label.name));
      if (!milestone || issue.milestone?.title !== milestone || !names.has(config.label) || issue.state !== "open" ||
        !Array.isArray(issue.assignees) || issue.assignees.length > 0 || names.has(labels.wip) ||
        (config.claimLabel && names.has(config.claimLabel)))
        throw new Error(`Issue #${number} dispatch authorization or worker ownership changed; holding without mutation`);
    }
    if (requiredTypes.length && issue.labels.some((label: any) => types.has(label.name) && label.name !== requiredTypes[0]))
      throw new Error(`Issue #${number} has contradictory type labels; owner correction is required`);
    return issue;
  };
  let issue = await read();
  const names = new Set(issue.labels.map((label: any) => label.name));
  const missing = issueLabels.filter((name) => !names.has(name));
  const missingMilestone = milestone && issue.milestone?.title !== milestone;
  if (missing.length) await gh("api", "-X", "POST", `${endpoint}/labels`,
    ...missing.flatMap((name) => ["-f", `labels[]=${name}`]));
  if (missingMilestone) {
    const planned = (await listMilestones("all")).find((candidate) => candidate.title === milestone);
    if (!planned || !Number.isSafeInteger(planned.number) || planned.number <= 0)
      throw new Error(`Required release milestone ${milestone} is unavailable`);
    await gh("api", "-X", "PATCH", endpoint, "-F", `milestone=${planned.number}`);
  }
  if (missing.length || missingMilestone) issue = await read();
  const verified = new Set(issue.labels.map((label: any) => label.name));
  const remaining = issueLabels.filter((name) => !verified.has(name));
  if (remaining.length) throw new Error(`Issue #${number} is missing required labels: ${remaining.join(", ")}`);
  if (milestone && issue.milestone?.title !== milestone)
    throw new Error(`Issue #${number} is missing required milestone ${milestone}`);
}

/** All tag names of the repo. */
export async function listTags(): Promise<string[]> {
  const out = await gh("api", "--paginate", `repos/${config.repo}/tags?per_page=100`, "--jq", ".[].name");
  return out.split("\n").filter(Boolean);
}

async function optionalMetadata(endpoint: string): Promise<any | null> {
  try { return JSON.parse(await gh("api", endpoint)); }
  catch (e: any) {
    if (/\bHTTP 404\b/.test(String(e.message))) return null;
    throw e;
  }
}

/** Resolve lightweight and annotated tags to the commit used by Actions, never the tag object. */
export async function tagCommit(tag: string): Promise<string | null> {
  let ref = await optionalMetadata(`repos/${config.repo}/git/ref/tags/${encodeURIComponent(tag)}`);
  if (!ref) return null;
  const seen = new Set<string>();
  for (let depth = 0; depth < 10; depth++) {
    const object = ref.object;
    if (!object || !/^[a-f\d]{40}$/i.test(object.sha)) throw new Error(`Invalid tag commit SHA for ${tag}`);
    if (object.type === "commit") return object.sha;
    if (object.type !== "tag" || seen.has(object.sha)) throw new Error(`Invalid annotated tag chain for ${tag}`);
    seen.add(object.sha);
    ref = await optionalMetadata(`repos/${config.repo}/git/tags/${object.sha}`);
    if (!ref) return null;
  }
  throw new Error(`Annotated tag chain is too deep for ${tag}`);
}

export interface ReleaseMetadata {
  id: number;
  tag_name: string;
  draft: boolean;
  published_at: string | null;
  assets: { name: string; state: string; size: number }[];
}

export async function releaseForTag(tag: string): Promise<ReleaseMetadata | null> {
  return optionalMetadata(`repos/${config.repo}/releases/tags/${encodeURIComponent(tag)}`);
}

export interface ReleaseWorkflowRun {
  id: number;
  run_attempt: number;
  run_started_at: string;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
}

/** Require a complete bounded set for this exact commit and workflow; manual dry runs do not count. */
export async function releaseWorkflowRuns(sha: string): Promise<ReleaseWorkflowRun[]> {
  const result = JSON.parse(await gh("api", `repos/${config.repo}/actions/workflows/${encodeURIComponent(config.releaseWorkflow)}/runs?head_sha=${encodeURIComponent(sha)}&event=push&per_page=100`));
  if (!Array.isArray(result?.workflow_runs) || !Number.isSafeInteger(result.total_count) ||
    result.total_count < 0 || result.total_count > 100 || result.total_count !== result.workflow_runs.length)
    throw new Error("Incomplete or invalid release workflow metadata");
  return result.workflow_runs;
}

export interface PrInfo {
  number: number;
  url: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  createdAt: string;
  statusCheckRollup: any[];
}

/** Open PRs the harness opened (branch nona/issue-N). */
export async function listHarnessPRs(): Promise<PrInfo[]> {
  const prs: PrInfo[] = JSON.parse(await gh("pr", "list", "-R", config.repo, "--state", "open", "--limit", "100",
    "--json", "number,url,headRefName,headRefOid,isDraft,mergeable,mergeStateStatus,createdAt,statusCheckRollup"));
  return prs
    .filter((p) => /^nona\/issue-\d+$/.test(p.headRefName))
    .map((p) => ({ ...p, statusCheckRollup: latestChecks(p.statusCheckRollup ?? []) }));
}

/**
 * The rollup lists a check once per workflow run on the head commit, so a cancelled or failed
 * run that a later run of the same workflow superseded still shows up next to the new result.
 * Keep only the newest entry per (workflow, check name), so a re-run that went green counts as green.
 */
export function latestChecks(checks: any[]): any[] {
  const key = (c: any) => c.__typename === "StatusContext" ? `status:${c.context}` : `${c.workflowName ?? ""}\u0000${c.name ?? ""}`;
  const at = (c: any) => Date.parse(c.startedAt ?? c.completedAt ?? c.createdAt ?? "") || 0;
  const latest = new Map<string, any>();
  for (const c of checks) {
    const k = key(c);
    const prev = latest.get(k);
    if (!prev || at(c) >= at(prev)) latest.set(k, c);
  }
  return [...latest.values()];
}

let allowedMethods: string[] | null = null;
async function pickMergeMethod(): Promise<string> {
  if (!allowedMethods) {
    const r = JSON.parse(await gh("api", `repos/${config.repo}`, "--jq", "{squash: .allow_squash_merge, merge: .allow_merge_commit, rebase: .allow_rebase_merge}"));
    allowedMethods = Object.keys(r).filter((k) => r[k]);
  }
  return allowedMethods.includes(config.mergeMethod) ? config.mergeMethod : (allowedMethods[0] ?? "merge");
}

export async function mergePR(pr: PrInfo): Promise<void> {
  const method = await pickMergeMethod();
  await gh("pr", "merge", String(pr.number), "-R", config.repo, `--${method}`, "--delete-branch", "--match-head-commit", pr.headRefOid);
}

/** Accepted is asynchronous: the response has no resulting commit SHA. Never retry here. */
export async function updateBranch(prNumber: number, expectedHead: string): Promise<void> {
  if (typeof expectedHead !== "string" || !/^[a-f\d]{40}$/i.test(expectedHead))
    throw new Error("update-branch requires a valid expected head SHA");
  await gh("api", "-X", "PUT", `repos/${config.repo}/pulls/${prNumber}/update-branch`, "-f", `expected_head_sha=${expectedHead}`);
}

/** Tail of the logs of failed Actions runs behind the PR's failing checks. */
export async function failedChecksLog(pr: PrInfo, maxChars = 15000): Promise<string> {
  const runIds = new Set<string>();
  for (const c of pr.statusCheckRollup ?? []) {
    const url: string = c.detailsUrl ?? c.targetUrl ?? "";
    const m = url.match(/actions\/runs\/(\d+)/);
    if (m && isFailed(c)) runIds.add(m[1]);
  }
  let out = "";
  for (const id of runIds) {
    const log = await gh("run", "view", id, "-R", config.repo, "--log-failed").catch((e) => String(e.message));
    out += `\n===== run ${id} =====\n` + log.split("\n").slice(-200).join("\n");
  }
  return out.length > maxChars ? out.slice(-maxChars) : out;
}

/** Committer date of a commit (ms since epoch). */
export async function commitDate(sha: string): Promise<number> {
  return Date.parse(await gh("api", `repos/${config.repo}/commits/${sha}`, "--jq", ".commit.committer.date"));
}

export function isFailed(c: any): boolean {
  const v = String(c.conclusion ?? c.state ?? "").toUpperCase();
  return ["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"].includes(v);
}

export function isCancelled(c: any): boolean {
  return String(c.conclusion ?? c.state ?? "").toUpperCase() === "CANCELLED";
}

/** A tag-triggered release build is queued or running (it needs every runner it can get). */
export async function releaseBuildRunning(): Promise<boolean> {
  const runs = JSON.parse(await gh("run", "list", "-R", config.repo, "--event", "push", "--limit", "30", "--json", "status,headBranch"));
  return runs.some((r: any) => r.status !== "completed" && /^v\d/.test(r.headBranch));
}

/** Re-run the cancelled workflow runs of a commit; returns how many were restarted. */
export async function rerunCancelled(sha: string): Promise<number> {
  const runs = JSON.parse(await gh("run", "list", "-R", config.repo, "--commit", sha, "--limit", "50", "--json", "databaseId,conclusion,workflowName"));
  const latest = new Map<string, any>(); // gh lists newest first: only the latest run per workflow counts
  for (const r of runs) if (!latest.has(r.workflowName)) latest.set(r.workflowName, r);
  let n = 0;
  for (const r of latest.values()) {
    if (r.conclusion === "cancelled") {
      await gh("run", "rerun", String(r.databaseId), "-R", config.repo);
      n++;
      continue;
    }
    // a run whose only bad jobs were cancelled (e.g. "The job was not acquired by Runner") concludes
    // "failure", not "cancelled": re-run just its failed/cancelled jobs
    if (r.conclusion !== "failure") continue;
    const jobs: any[] = JSON.parse(await gh("run", "view", String(r.databaseId), "-R", config.repo, "--json", "jobs")).jobs ?? [];
    const bad = jobs.filter((j) => ["failure", "cancelled", "timed_out", "startup_failure"].includes(String(j.conclusion)));
    if (!bad.length || !bad.every((j) => j.conclusion === "cancelled")) continue;
    await gh("run", "rerun", String(r.databaseId), "-R", config.repo, "--failed");
    n++;
  }
  return n;
}

/** Cancel the queued or running workflow runs of a commit; returns how many were cancelled. */
export async function cancelPending(sha: string): Promise<number> {
  const runs = JSON.parse(await gh("run", "list", "-R", config.repo, "--commit", sha, "--limit", "50", "--json", "databaseId,status"));
  let n = 0;
  for (const r of runs) {
    if (r.status === "completed") continue;
    await gh("run", "cancel", String(r.databaseId), "-R", config.repo).catch(() => {});
    n++;
  }
  return n;
}

export function isPending(c: any): boolean {
  if (c.__typename === "StatusContext") return ["PENDING", "EXPECTED"].includes(String(c.state).toUpperCase());
  return String(c.status ?? "").toUpperCase() !== "COMPLETED";
}

/** Close a PR with a comment and delete its branch. */
export async function closePR(prNumber: number, body: string): Promise<void> {
  await gh("pr", "close", String(prNumber), "-R", config.repo, "--comment", body, "--delete-branch");
}

/** Close an issue as not planned with a comment, releasing the harness claim. */
export async function closeIssue(issueNumber: number, body: string): Promise<void> {
  await gh("issue", "edit", String(issueNumber), "-R", config.repo, ...unclaim()).catch(() => {});
  await gh("issue", "close", String(issueNumber), "-R", config.repo, "--reason", "not planned", "--comment", body);
}

export async function commentPR(prNumber: number, body: string): Promise<void> {
  await gh("pr", "comment", String(prNumber), "-R", config.repo, "--body", body);
}

export async function countPRComments(prNumber: number, needle: string): Promise<number> {
  const out = await gh("api", "--paginate", `repos/${config.repo}/issues/${prNumber}/comments?per_page=100`,
    "--jq", `[.[] | select(.body | contains("${needle}"))] | length`);
  return out.split("\n").filter(Boolean).reduce((a, b) => a + Number(b), 0);
}

/** Merge commit of the merged PR that closed this issue, if any. */
export async function closingMergeCommit(issueNumber: number): Promise<string | null> {
  const prs = JSON.parse(await gh("issue", "view", String(issueNumber), "-R", config.repo, "--json", "closedByPullRequestsReferences",
    "--jq", ".closedByPullRequestsReferences"));
  for (const p of prs ?? []) {
    const info = JSON.parse(await gh("pr", "view", String(p.number), "-R", config.repo, "--json", "state,mergeCommit"));
    if (info.state === "MERGED" && info.mergeCommit?.oid) return info.mergeCommit.oid;
  }
  return null;
}

export async function setLabels(issueNumber: number, add: string[], remove: string[]): Promise<void> {
  await gh("issue", "edit", String(issueNumber), "-R", config.repo,
    ...add.flatMap((l) => ["--add-label", l]), ...remove.flatMap((l) => ["--remove-label", l]));
}

// ---- who may give work to the harness -------------------------------------------------------

let trusted: Set<string> | null = null;
export async function trustedUsers(): Promise<Set<string>> {
  if (!trusted) {
    const me = (await gh("api", "user", "--jq", ".login")).toLowerCase();
    trusted = new Set([me, ...config.trustedUsers]);
  }
  return trusted;
}

const AWAIT_MARK = "🤖 nona: waiting for approval";

/**
 * An issue may be worked on if a trusted user wrote it, or a trusted user commented the approve
 * command on it (only comments by trusted users count). Otherwise ask once for approval.
 */
export async function isAuthorized(issue: Issue): Promise<{ ok: boolean; why: string }> {
  const t = await trustedUsers();
  const author = issue.author?.login?.toLowerCase() ?? "";
  if (t.has(author)) return { ok: true, why: `author ${author}` };
  const out = await gh("api", "--paginate", `repos/${config.repo}/issues/${issue.number}/comments?per_page=100`,
    "--jq", ".[] | {user: {login: .user.login}, body}");
  const comments: { user: { login: string }; body: string }[] = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const cmd = config.approveCommand.toLowerCase();
  const approver = comments.find((c) => t.has(c.user.login.toLowerCase()) && c.body.trim().toLowerCase().startsWith(cmd));
  if (approver) return { ok: true, why: `approved by ${approver.user.login}` };
  if (!comments.some((c) => c.body.includes(AWAIT_MARK))) {
    await comment(issue, `${AWAIT_MARK}. @${issue.author?.login ?? "author"} is not on the trusted list, so the harness will not work on this until a maintainer comments \`${config.approveCommand}\`.`).catch(() => {});
  }
  return { ok: false, why: `author ${author || "?"} is not trusted and no approval yet` };
}
