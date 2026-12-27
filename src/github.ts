import { isNonaTarget } from "./nona-target.js";
import { setTimeout as pause } from "node:timers/promises";
import { nonaRepository, nonaRepositoryId } from "../scripts/repository-target.mjs";
import { config, labels } from "./config.js";
import { sh } from "./sh.js";
import { readChecks } from "./throughput.js";
import type { InventoryTask } from "./dashboard.js";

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

/** Allow only known reads. Even a field without -X can turn gh api into a POST. */
function retryableRead(args: string[]): boolean {
  if (args[0] !== "api")
    return ["issue", "pr", "repo", "run"].includes(args[0]) && ["view", "list"].includes(args[1]);
  if (args[1] === "graphql") {
    // Only the fixed check inventory query, never arbitrary documents or mutations.
    return args[2] === "-f" && args[3] === "query=" + checkQuery && args.length % 2 === 0 &&
      args.slice(4).every((arg, index) => index % 2 ? /^(owner|repo|sha|cursor)=/.test(arg) : arg === "-f");
  }
  let endpoint = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--paginate" || arg === "--slurp") continue;
    if (arg === "--jq" && args[i + 1] && !args[i + 1].startsWith("-")) { i++; continue; }
    if (endpoint || !(arg === "user" || arg.startsWith("repos/"))) return false;
    endpoint = true;
  }
  return endpoint;
}

async function gh(...args: string[]): Promise<string> {
  const retries = retryableRead(args) ? 2 : 0;
  for (let attempt = 0; ; attempt++) {
    try { return await sh("gh", args, undefined, 3 * 60_000); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= retries || !/\bHTTP (?:502|503|504)\b|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)\b|timed out|connection reset|TLS handshake timeout|i\/o timeout|unexpected EOF/i.test(message))
        throw error;
      await pause(attempt === 0 ? 250 : 600);
    }
  }
}

/** Bounded REST boundary for the maintenance protocol; never uses the status ID cache. */
export async function maintenanceAPI(...args: string[]): Promise<any> {
  return JSON.parse(await gh("api", ...args));
}

export async function verifyTargetRepository(): Promise<void> {
  if (!isNonaTarget(config.repo)) return;
  const repository = await maintenanceAPI("repos/" + config.repo);
  if (repository.id !== nonaRepositoryId || repository.full_name !== nonaRepository)
    throw new Error("Nona repository identity does not match the confirmed canonical target");
  // GitHub returns the new owner in PR URLs and repository metadata even
  // when a legacy installation still uses the former slug in its profile.
  config.repo = nonaRepository;
}

/** Open issues with the harness label that nobody is working on yet. */
export async function listFreeIssues(current?: string): Promise<Issue[]> {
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
  const read = async (query: string): Promise<Issue[]> => JSON.parse(await gh(
    "issue", "list", "-R", config.repo, "--state", "open", "--search", query,
    "--json", ISSUE_FIELDS, "--limit", "1000",
  ));
  const issues = await read(search);
  // A saturated repository search may contain only parked work. Retain the
  // broad scan for milestone assignment and prefer the more recent observation.
  if (current && issues.length >= 1000) {
    const byNumber = new Map(issues.map(i => [i.number, i]));
    for (const i of await read(`${search} milestone:"${current}"`)) byNumber.set(i.number, i);
    return [...byNumber.values()].sort((a, b) => a.number - b.number);
  }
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

// Only the leading local references in a dependency declaration are relevant.
// A later sentence can mention the roadmap, unrelated PRs or examples.
function declaredDependencies(body: string): number[] {
  const ids = new Set<number>();
  let fence = "";
  for (const line of body.split("\n")) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = "";
      continue;
    }
    if (fence) continue;
    const clause = /^\s*(?:[-*]\s+)?depends on\s+([^.!?;]+)/i.exec(line)?.[1];
    if (!clause) continue;
    const list = /^(?:[^#]{1,160}\s(?:in|from)\s+)?(#\d+\b(?:(?:,\s*(?:and\s+)?|\s+and\s+)#\d+\b)*)/i.exec(clause)?.[1];
    for (const match of list?.matchAll(/#(\d+)/g) ?? []) {
      const id = Number(match[1]);
      if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    }
  }
  return [...ids];
}

/** One paginated read of open issues and PRs for the read-only dashboard. */
export async function dashboardInventory(): Promise<InventoryTask[]> {
  const out = await gh("api", "--paginate", `repos/${config.repo}/issues?state=open&per_page=100`, "--jq",
    '.[] | {number,kind:(if .pull_request then "pr" else "issue" end),title,milestone:(.milestone.title // null),labels:[.labels[].name],assignees:[.assignees[].login],body:(if .pull_request then null else .body end)}');
  return out.split("\n").filter(line => line.trim()).map(line => {
    const { body, ...task } = JSON.parse(line) as InventoryTask & { body?: string | null };
    const dependencies = task.kind === "issue" ? declaredDependencies(body ?? "") : [];
    return dependencies.length ? { ...task, dependencies } : task;
  });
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

/** Read-only status discovery. Mutation requires the attempt-owned comment and label event history. */
const MARKER = "<!-- nona-status ";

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
  const m = c.body.match(/<!-- nona-status (\{.*?\}) -->/s);
  try {
    return m ? (JSON.parse(m[1]) as Status) : null;
  } catch {
    return null;
  }
}

const prIdentityFields = "url,state,baseRefName,headRefName,headRepository,isCrossRepository";
const harnessBranch = /^nona\/issue-[1-9]\d*$/;

function sameRepoPR(pr: Partial<PrInfo>, base: string, branch: string): boolean {
  return pr?.state === "OPEN" && pr.baseRefName === base && typeof branch === "string" && branch.length > 0 &&
    pr.headRefName === branch && pr.isCrossRepository === false &&
    pr.headRepository?.nameWithOwner?.toLowerCase() === config.repo.toLowerCase();
}

/** Never publish through an ambiguous branch name or a competing base. */
export async function findOpenPR(branch: string, base: string): Promise<string | null> {
  if (!harnessBranch.test(branch)) throw new Error("Unexpected publication branch");
  const rows = JSON.parse(await gh("pr", "list", "-R", config.repo, "--head", branch, "--state", "open",
    "--json", prIdentityFields, "--limit", "100"));
  if (!Array.isArray(rows) || rows.length >= 100) throw new Error("Incomplete open PR lookup");
  const local = rows.filter(row => row?.isCrossRepository !== true);
  if (local.length > 1) throw new Error("Multiple open PRs share the publication branch");
  if (!local.length) return null;
  if (!sameRepoPR(local[0], base, branch)) throw new Error("Open PR repository, base or head does not match the workspace");
  prNumber(local[0].url);
  return local[0].url;
}

export async function comment(issue: Issue, body: string): Promise<void> {
  await gh("issue", "comment", String(issue.number), "-R", config.repo, "--body", body);
}

export async function defaultBranch(): Promise<string> {
  return gh("repo", "view", config.repo, "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name");
}

/** Labels a pull request takes over from its issue (AGENTS.md: the PR has its issue's type label). */
const prTypes = new Set(["bug", "enhancement", "documentation"]);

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
  const declaration = new RegExp("^(?:required\\s+(?:(?:pr|ci)\\s+)?labels?\\b\\s*(?::|=|are\\b)?|(?:pr|ci)\\s+labels?\\s*:)\\s*(" + list + ")", "i");
  const directive = /^(?:please\s+)?(?:apply|add|include|use|put|require|(?:the\s+)?pr\s+(?:requires|needs|must\s+(?:have|carry|include)))\s+(?:(?:required|applicable)\s+)?/i;
  const assignment = new RegExp("^(" + list + ")\\s+(?:is|are)\\s+required\\b", "i");
  const names = new RegExp("^(" + list + ")(?=\\s|$|,)", "i");
  // Markdown quoting identifies a label, not a request. Require an affirmative
  // declaration even when the issue mentions the literal label or its purpose.
  for (const statement of text.split(/[\r\n!?;]|\.(?=\s|$)/)) {
    const clause = statement.trim().replace(/^[-*]\s+/, "").slice(0, 240)
      .replace(/[`*]/g, "").split(/\bwithout\b/i, 1)[0].trim();
    if (/\b(?:optional|not required|not needed|do not|don't)\b/i.test(clause)) continue;
    const normalized = clause.replace(/\b(?:the\s+)?(full-ci|gc-stress)\b(?:\s+(?:(?:pr|ci)\s+)?labels?\b)?/gi, "$1");
    const match = declaration.exec(clause) ?? (directive.test(normalized)
      ? names.exec(normalized.replace(directive, "")) : assignment.exec(normalized));
    for (const label of match?.[1].toLowerCase().match(/[a-z][a-z0-9_:-]*/g) ?? [])
      requested.add(label);
  }
  const asks = (label: string) => issue.labels?.some(l => l.name === label) || requested.has(label);
  const fullCi = /^(src\/backend\/(arm64|bsd|darwin|macho)\/|src\/.*loader|scripts\/(bootstrap-selfhost|verify-selfhost|native-cli-smoke|package-native-cli)|tests\/selfhost-|\.github\/workflows\/(self-hosting|native-platforms|release)\.yml|package(-lock)?\.json$)/;
  const gcStress = /^src\/runtime\/(gc|memory|heap-layout|roots?|alloc[a-z-]*)\.ts$/;
  const sharedRuntime = files.some((f) => /^src\/(lib\/(runtime|modules)|runtime)\//.test(f));
  const out: string[] = [];
  // Darwin and BSD also emit their native runtime through the Linux shim generator.
  if (sharedRuntime || asks("full-ci") || files.some((f) => fullCi.test(f) || f === "src/backend/linux/shims.ts")) out.push("full-ci");
  if (sharedRuntime || asks("gc-stress") || files.some((f) => gcStress.test(f))) out.push("gc-stress");
  return out;
}

async function readPRMetadata(prUrl: string): Promise<any> {
  const metadata = JSON.parse(await gh("pr", "view", prUrl, "-R", config.repo, "--json", "labels,milestone,headRefOid"));
  if (!Array.isArray(metadata.labels)) throw new Error(`Invalid PR label metadata for ${prUrl}`);
  return metadata;
}

async function verifyPRLabels(prUrl: string, required: string[]): Promise<any> {
  const metadata = await readPRMetadata(prUrl);
  const names = new Set(metadata.labels.map((label: any) => label.name));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length) throw new Error(`PR is missing required labels: ${missing.join(", ")}`);
  return metadata;
}

function prNumber(prUrl: string): number {
  const url = new URL(prUrl);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password ||
    url.search || url.hash || !match || `${match[1]}/${match[2]}`.toLowerCase() !== config.repo.toLowerCase() ||
    !Number.isSafeInteger(Number(match[3])))
    throw new Error(`Invalid PR URL for ${config.repo}: ${prUrl}`);
  return Number(match[3]);
}

/** CI labels are a publication requirement: failed edits or missing read-back evidence stop a push. */
export async function addPRLabels(prUrl: string, add: string[], beforeWrite?: () => Promise<void>): Promise<{ added: boolean; headSha?: string }> {
  if (add.length === 0) return { added: false };
  const number = prNumber(prUrl);
  const before = await readPRMetadata(prUrl);
  const present = new Set(before.labels.map((label: any) => label.name));
  const missing = add.filter((name) => !present.has(name));
  const added = missing.length > 0;
  // gh pr edit queries organization metadata even for a label-only change.
  // The repository-scoped REST endpoint needs no read:org token permission.
  if (added) {
    await beforeWrite?.();
    await gh("api", "-X", "POST", `repos/${config.repo}/issues/${number}/labels`,
      ...missing.flatMap((name) => ["-f", `labels[]=${name}`]));
  }
  const after = await verifyPRLabels(prUrl, add);
  if (!/^[a-f\d]{40}$/i.test(after.headRefOid ?? ""))
    throw new Error(`Invalid PR head SHA after repairing labels for ${prUrl}`);
  return { added, headSha: after.headRefOid };
}

function publicationLabels(issue: Issue, extraLabels: string[]): string[] {
  const inherited = (issue.labels ?? []).map(l => l.name).filter(name => prTypes.has(name) || name === "complex");
  const required = [...new Set([...inherited, ...extraLabels])];
  requiredIssueTypes(required);
  if (isNonaTarget(config.repo) && !issue.milestone?.title)
    throw new Error(`Missing planned release milestone for issue #${issue.number}`);
  if (issue.milestone && (!Number.isSafeInteger(issue.milestone.number) || issue.milestone.number <= 0))
    throw new Error(`Invalid planned milestone for issue #${issue.number}`);
  return required;
}

const publicationBody = (issue: Issue, body: string) => {
  const prefix = body.startsWith("<!-- nona-hosted-evidence -->") ? "Related to" : "Closes";
  const report = body.replace(/\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd])?|resolv(?:e[sd]?|ing))\s+(?=(?:[\w.-]+\/[\w.-]+)?#\d+|https:\/\/github\.com\/)/gi, "Related to ");
  return `${prefix} #${issue.number}\n\n${report}`.replaceAll("\r\n", "\n").slice(0, 60000);
};

async function publicationState(url: string, branch: string, base: string) {
  prNumber(url);
  const pr = JSON.parse(await gh("pr", "view", url, "-R", config.repo, "--json",
    prIdentityFields + ",headRefOid,body,isDraft,labels,milestone"));
  if (!harnessBranch.test(branch) || !sameRepoPR(pr, base, branch) || pr.url !== url)
    throw new Error(`Invalid publication metadata (PR identity, base or head branch) for ${url}`);
  if (typeof pr.body !== "string") throw new Error(`Invalid publication metadata (body) for ${url}`);
  if (typeof pr.isDraft !== "boolean") throw new Error(`Invalid publication metadata (draft) for ${url}`);
  if (!Array.isArray(pr.labels) || !pr.labels.every((l: any) => typeof l?.name === "string" && l.name))
    throw new Error(`Invalid publication metadata (labels) for ${url}`);
  if (typeof pr.headRefOid !== "string" || !/^[a-f\d]{40}$/i.test(pr.headRefOid))
    throw new Error(`Invalid publication metadata (head) for ${url}`);
  return { url, headRefOid: pr.headRefOid as string, body: (pr.body as string).replaceAll("\r\n", "\n"), isDraft: pr.isDraft as boolean,
    milestone: pr.milestone as Issue["milestone"], names: pr.labels.map((l: { name: string }) => l.name) as string[] };
}

function plannedMilestoneMatches(issue: Issue, actual: Issue["milestone"]): boolean {
  return !issue.milestone || (actual?.title === issue.milestone.title && actual?.number === issue.milestone.number);
}

const wrongType = (name: string, required: string[]) => prTypes.has(name) && required.some(l => prTypes.has(l)) && !required.includes(name);

function verifyPublication(pr: Awaited<ReturnType<typeof publicationState>>, issue: Issue, body: string,
  required: string[], draft: boolean, head?: string): void {
  const changed: string[] = [];
  if (pr.isDraft !== draft) changed.push("draft");
  if (pr.body !== publicationBody(issue, body)) changed.push("body");
  if (!plannedMilestoneMatches(issue, pr.milestone)) changed.push("milestone");
  if (required.some(label => !pr.names.includes(label)) || pr.names.some(label => wrongType(label, required)))
    changed.push("labels");
  if (head !== undefined && pr.headRefOid !== head) changed.push("head");
  if (changed.length) throw new Error(`PR publication metadata changed (${changed.join(", ")}) for ${pr.url}`);
}

async function verifyPublicationRef(branch: string, head: string): Promise<void> {
  const ref = await maintenanceAPI(`repos/${config.repo}/git/ref/heads/${branch}`);
  if (ref?.ref !== `refs/heads/${branch}` || ref.object?.type !== "commit" || ref.object.sha !== head)
    throw new Error(`Live publication branch head does not match the expected commit for ${branch}`);
}

async function ensureDraft(url: string, branch: string, base: string, beforeWrite?: () => Promise<void>) {
  let pr = await publicationState(url, branch, base);
  if (!pr.isDraft) {
    await beforeWrite?.();
    await gh("pr", "ready", url, "-R", config.repo, "--undo");
    pr = await publicationState(url, branch, base);
    if (!pr.isDraft) throw new Error("PR is still ready after draft conversion");
  }
  return pr;
}

export async function holdPRForReview(branch: string, base: string, beforeWrite?: () => Promise<void>): Promise<void> {
  const url = await findOpenPR(branch, base);
  if (url) await ensureDraft(url, branch, base, beforeWrite);
}

/** Keep a reused PR in draft throughout metadata repair and code publication. */
export async function stagePR(url: string, issue: Issue, branch: string, base: string, body: string,
  ci: string[], beforeWrite?: () => Promise<void>): Promise<string> {
  const required = publicationLabels(issue, ci);
  const endpoint = `repos/${config.repo}/issues/${prNumber(url)}`;
  let pr = await ensureDraft(url, branch, base, beforeWrite);
  const missing = required.filter(label => !pr.names.includes(label));
  if (missing.length) {
    await beforeWrite?.();
    await gh("api", "-X", "POST", endpoint + "/labels", ...missing.flatMap(label => ["-f", `labels[]=${label}`]));
  }
  for (const label of pr.names) {
    if (wrongType(label, required)) {
      await beforeWrite?.();
      await gh("api", "-X", "DELETE", endpoint + "/labels/" + encodeURIComponent(label));
    }
  }
  const fields = [];
  if (pr.body !== publicationBody(issue, body)) fields.push("-f", "body=" + publicationBody(issue, body));
  if (issue.milestone && !plannedMilestoneMatches(issue, pr.milestone))
    fields.push("-F", "milestone=" + issue.milestone.number);
  if (fields.length) {
    await beforeWrite?.();
    await gh("api", "-X", "PATCH", endpoint, ...fields);
  }
  pr = await publicationState(url, branch, base);
  verifyPublication(pr, issue, body, required, true);
  return pr.headRefOid;
}

/** Verify the exact synchronized head before exposing it as ready, then read readiness back. */
export async function finishPR(url: string, issue: Issue, branch: string, base: string, body: string,
  ci: string[], draft: boolean, head: string, beforeWrite?: () => Promise<void>): Promise<void> {
  const required = publicationLabels(issue, ci);
  if (typeof head !== "string" || !/^[a-f\d]{40}$/i.test(head)) throw new Error("Invalid expected publication head");
  let pr = await publicationState(url, branch, base);
  const verifyRef = isNonaTarget(config.repo) || pr.headRefOid !== head;
  // The PR projection can lag a push. Only a stale head may wait, and
  // only while the branch itself points to the exact published commit.
  for (const delay of [250, 750, 1500, 3000]) {
    if (pr.headRefOid === head) break;
    verifyPublication(pr, issue, body, required, true);
    await verifyPublicationRef(branch, head);
    await pause(delay);
    pr = await publicationState(url, branch, base);
  }
  verifyPublication(pr, issue, body, required, true, head);
  if (verifyRef) await verifyPublicationRef(branch, head);
  if (!draft) {
    await beforeWrite?.();
    if (verifyRef) {
      // Ownership checks can take time. Never wait out a second change.
      verifyPublication(await publicationState(url, branch, base), issue, body, required, true, head);
      await verifyPublicationRef(branch, head);
    }
    await gh("pr", "ready", url, "-R", config.repo);
    verifyPublication(await publicationState(url, branch, base), issue, body, required, false, head);
  }
}

export async function openPR(issue: Issue, branch: string, base: string, body: string, draft = false,
  extraLabels: string[] = [], beforeWrite?: () => Promise<void>): Promise<string> {
  const prLabels = publicationLabels(issue, extraLabels);
  const milestone = issue.milestone?.title;
  await beforeWrite?.();
  const url = await gh(
    "pr", "create", "-R", config.repo,
    "--head", branch, "--base", base,
    "--title", `[nona] ${issue.title}`,
    "--body", publicationBody(issue, body),
    ...prLabels.flatMap((l) => ["--label", l]),
    ...(milestone ? ["--milestone", milestone] : []),
    "--draft",
  );
  const head = await stagePR(url, issue, branch, base, body, extraLabels, beforeWrite);
  if (!draft) await finishPR(url, issue, branch, base, body, extraLabels, false, head, beforeWrite);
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
  const pages = await maintenanceAPI("--paginate", "--slurp", `repos/${config.repo}/milestones?state=${state}&per_page=100`);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error("Invalid milestone pages");
  return pages.flat();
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
  state: string;
  milestone?: string;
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
  if (i?.number !== n || typeof i.state !== "string" || typeof i.title !== "string" ||
      !Array.isArray(i.assignees) || !Array.isArray(i.labels) ||
      !i.labels.every((label: any) => typeof label?.name === "string"))
    throw new Error(`Unavailable assignment metadata for issue #${n}`);
  return {
    state: i.state.toUpperCase(),
    milestone: i.milestone?.title,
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
  stateReason?: string | null;
  labels: { name: string }[];
  /** ISO time the issue was opened. */
  createdAt: string;
}

/**
 * Issues (not PRs) of a version, open and closed. Read with the REST issues API by milestone number:
 * `gh issue list --milestone` now and then came back empty for a version that still had open issues,
 * and the harness then took the next version as the current one and started its issues.
 */
export async function issuesInMilestone(milestone: string | Milestone, includeOpenPRs = false): Promise<MilestoneIssue[]> {
  const ms = typeof milestone === "string"
    ? (await listMilestones("all")).find(m => m.title === milestone)
    : milestone;
  if (!ms || !Number.isSafeInteger(ms.number) || ms.number <= 0)
    throw new Error(`Requested milestone ${ms?.title ?? milestone} is unavailable; cannot verify its issues`);
  const out = await gh(
    "api", "--paginate", `repos/${config.repo}/issues?milestone=${ms.number}&state=all&per_page=100`,
    "--jq", ".[] | select(.pull_request == null" + (includeOpenPRs ? ' or .state == "open"' : "") + ") | {number, title, state: (.state | ascii_upcase), stateReason: .state_reason, labels: [.labels[] | {name}], createdAt: .created_at}",
  );
  const issues = out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as MilestoneIssue);
  if (issues.length === 0 && (ms.open_issues !== 0 || ms.closed_issues !== 0))
    throw new Error(`Milestone ${ms.title} returned no issues without verified zero counters`);
  return issues;
}

/** REST issues include PRs; counters and issue-only lists cannot prove there is no open member. */
export async function milestoneHasNoOpenMembers(number: number): Promise<boolean> {
  const members = JSON.parse(await gh("api", `repos/${config.repo}/issues?milestone=${number}&state=open&per_page=5`));
  if (!Array.isArray(members)) throw new Error(`Invalid open milestone member metadata for ${number}`);
  return members.length === 0;
}

function requiredIssueTypes(issueLabels: string[]): string[] {
  const types = new Set(["bug", "enhancement", "documentation"]);
  const requiredTypes = [...new Set(issueLabels.filter((name) => types.has(name)))];
  if (requiredTypes.length > 1 || (isNonaTarget(config.repo) && requiredTypes.length !== 1))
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
export async function releaseWorkflowRuns(sha: string, tag?: string): Promise<ReleaseWorkflowRun[]> {
  const path = `repos/${config.repo}/actions/workflows/${encodeURIComponent(config.releaseWorkflow)}/runs?head_sha=${encodeURIComponent(sha)}&event=push&per_page=100`;
  const runs = await readReleaseRuns(path);
  // A transient empty Actions index can make a published release look unfinished.
  // Never replace a nonempty result or use an earlier successful observation.
  if (runs.length || !tag) return runs;
  return readReleaseRuns(path + "&branch=" + encodeURIComponent(tag));
}

async function readReleaseRuns(path: string): Promise<ReleaseWorkflowRun[]> {
  const result = JSON.parse(await gh("api", path));
  if (!Array.isArray(result?.workflow_runs) || !Number.isSafeInteger(result.total_count) ||
    result.total_count < 0 || result.total_count > 100 || result.total_count !== result.workflow_runs.length)
    throw new Error("Incomplete or invalid release workflow metadata");
  return result.workflow_runs;
}

export interface PrInfo {
  body?: string;
  number: number;
  url: string;
  state?: string;
  baseRefName?: string;
  baseRefOid?: string;
  isCrossRepository?: boolean;
  headRepository?: { nameWithOwner?: string };
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  createdAt: string;
  statusCheckRollup: any[];
  incompleteChecks?: boolean;
  evidencePending?: boolean;
}

const checkQuery = `query($owner:String!, $repo:String!, $sha:GitObjectID!, $cursor:String) {
  repository(owner:$owner,name:$repo) {
    object(oid:$sha) { ... on Commit {
      oid statusCheckRollup { contexts(first:100,after:$cursor) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { __typename
          ... on CheckRun { id name detailsUrl status conclusion startedAt completedAt
            checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { id context state targetUrl createdAt }
        }
      } }
    } }
  }
}`;

async function completeRollup(pr: PrInfo) {
  // A short CLI summary has no totalCount or cursor. For Nona, verify even
  // small nonempty summaries against the exact commit before trusting them.
  if (!Array.isArray(pr.statusCheckRollup) || !pr.statusCheckRollup.length) return;
  const minimum = Math.min(100, pr.statusCheckRollup.length);
  if (minimum < 100 && !isNonaTarget(config.repo)) return;
  const [owner, repo] = config.repo.split("/");
  const inventory = await readChecks(pr.headRefOid, cursor =>
    maintenanceAPI("graphql", "-f", "query=" + checkQuery, "-f", "owner=" + owner, "-f", "repo=" + repo,
      "-f", "sha=" + pr.headRefOid, ...(cursor ? ["-f", "cursor=" + cursor] : [])), minimum);
  const identity = (c: any) => c.__typename === "StatusContext" ? "status:" + c.context : "job:" + c.name;
  const names = new Set(inventory.map(identity));
  if (pr.statusCheckRollup.some(c => !names.has(identity(c))))
    throw Error("Pinned check inventory omitted a PR check");
  pr.statusCheckRollup = inventory;
}

/** Open PRs the harness opened (branch nona/issue-N). */
export async function listHarnessPRs(base: string, observeOther?: (pr: PrInfo) => void): Promise<PrInfo[]> {
  const prs: PrInfo[] = JSON.parse(await gh("pr", "list", "-R", config.repo, "--state", "open", "--limit", "1000",
    "--base", base, "--json", prIdentityFields + ",number,body,baseRefOid,headRefOid,isDraft,mergeable,mergeStateStatus,createdAt,statusCheckRollup"));
  // Overlap only independent reads. Each PR walks its own cursors in order.
  // Keep the original list order for observation and maintenance decisions.
  const nona = isNonaTarget(config.repo);
  const pending = prs.values();
  async function collect() {
    for (const p of pending) {
      if (!(harnessBranch.test(p.headRefName) || (observeOther && nona)) ||
          !sameRepoPR(p, base, p.headRefName)) continue;
      try { await completeRollup(p); }
      catch {
        p.statusCheckRollup = [{ name: "Incomplete GitHub check inventory", status: "UNKNOWN" }];
        p.incompleteChecks = true;
      }
    }
  }
  await Promise.all(Array.from({ length: nona ? Math.min(3, prs.length) : 1 }, collect));
  const normalized = prs.map(p => ({ ...p, evidencePending: p.body?.includes("<!-- nona-hosted-evidence -->"),
    statusCheckRollup: latestChecks(p.statusCheckRollup ?? []) }));
  return normalized.filter(p => {
    if (harnessBranch.test(p.headRefName) && sameRepoPR(p, base, p.headRefName)) return true;
    observeOther?.(p);
    return false;
  });
}

/**
 * The rollup lists a check once per workflow run on the head commit, so a cancelled or failed
 * run that a later run of the same workflow superseded still shows up next to the new result.
 * Drop only demonstrably older runs. A tie or a queued check without a start time must
 * survive in either array order so an earlier success can't mask missing evidence.
 */
export function latestChecks(checks: any[]): any[] {
  // Metadata-only PR events can skip every job while the original run is still
  // executing. Deduplicate skips separately so they cannot replace real results.
  const key = (c: any) => c.__typename === "StatusContext" ? `status:${c.context}`
    : JSON.stringify([c.workflowName ?? "", c.name ?? "", String(c.conclusion).toUpperCase() === "SKIPPED"]);
  const at = (c: any) => Date.parse(c.__typename === "StatusContext" ? c.createdAt : c.startedAt);
  const newest = new Map<string, number>();
  for (const c of checks) {
    const time = at(c);
    if (Number.isFinite(time)) newest.set(key(c), Math.max(time, newest.get(key(c)) ?? -Infinity));
  }
  return checks.filter(c => !Number.isFinite(at(c)) || at(c) === newest.get(key(c)));
}

let allowedMethods: string[] | null = null;
async function pickMergeMethod(): Promise<string> {
  if (!allowedMethods) {
    const r = JSON.parse(await gh("api", `repos/${config.repo}`, "--jq", "{squash: .allow_squash_merge, merge: .allow_merge_commit, rebase: .allow_rebase_merge}"));
    allowedMethods = Object.keys(r).filter((k) => r[k]);
  }
  return allowedMethods.includes(config.mergeMethod) ? config.mergeMethod : (allowedMethods[0] ?? "merge");
}

export function checksSucceeded(checks: any[]): boolean {
  const outcomes = checks.map(c => String(c.conclusion ?? c.state ?? "").toUpperCase());
  return !checks.some(isPending) && outcomes.includes("SUCCESS") &&
    outcomes.every(outcome => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(outcome));
}

/** A successful quick job alone cannot authorize a Nona merge. The rollup
 * belongs to the pinned head, while the final check names the tested base. */
export function integrationState(pr: Pick<PrInfo, "baseRefName" | "baseRefOid" | "statusCheckRollup">):
  "verified" | "stale" | "unverified" {
  if (pr.baseRefName !== "main" || !pr.baseRefOid || !/^[a-f0-9]{40}$/.test(pr.baseRefOid))
    return "unverified";
  const gates = latestChecks(pr.statusCheckRollup ?? []).filter(c =>
    c.workflowName === "PR validation" && /^Integrated [a-f0-9]{40}$/.test(c.name));
  const current = gates.filter(c => c.name === "Integrated " + pr.baseRefOid);
  if (!current.length) return gates.length ? "stale" : "unverified";
  return current.every(c => !isPending(c) && c.conclusion === "SUCCESS") ? "verified" : "unverified";
}

export async function mergePR(pr: PrInfo, base?: string, beforeMerge?: () => Promise<void>, expectedVersion?: string): Promise<void> {
  const expectedBase = base ?? (config.baseBranch || await defaultBranch());
  await beforeMerge?.();
  // Some repositories delete merged branches automatically. Even without --delete-branch
  // a dependent PR needs its parent preserved until the stack has been retargeted.
  const children = await maintenanceAPI(`repos/${config.repo}/pulls?state=open&base=${encodeURIComponent(pr.headRefName)}&per_page=1`);
  if (!Array.isArray(children) || children.length) throw new Error("Dependent PRs or unknown stack state; preserving the parent branch");
  const live = JSON.parse(await gh("pr", "view", String(pr.number), "-R", config.repo, "--json",
    prIdentityFields + ",number,body,milestone,baseRefOid,headRefOid,isDraft,mergeable,mergeStateStatus,statusCheckRollup"));
  if (expectedVersion !== undefined && live.milestone?.title !== expectedVersion)
    throw new Error("PR milestone changed or is missing; automatic merge held");
  await completeRollup(live);
  if (live.body?.includes("<!-- nona-hosted-evidence -->")) throw new Error("Final evidence review outstanding");
  if (!sameRepoPR(live, expectedBase, pr.headRefName) || live.number !== pr.number || live.isDraft !== false ||
    !/^[a-f\d]{40}$/i.test(pr.headRefOid) || live.headRefOid !== pr.headRefOid ||
    live.mergeable !== "MERGEABLE" || !["CLEAN", "HAS_HOOKS"].includes(live.mergeStateStatus) ||
    !Array.isArray(live.statusCheckRollup) || !checksSucceeded(latestChecks(live.statusCheckRollup)))
    throw new Error("PR identity, base, mergeability or current checks no longer authorize this merge");
  if (isNonaTarget(config.repo) && (live.baseRefOid !== pr.baseRefOid ||
    integrationState(live) !== "verified"))
    throw new Error("Current head lacks integrated Nona validation against the pinned main commit");
  const method = await pickMergeMethod();
  if (isNonaTarget(config.repo)) {
    // baseRefOid is PR comparison metadata and can lag the actual target ref.
    const ref = await maintenanceAPI(`repos/${config.repo}/git/ref/heads/${expectedBase}`);
    if (ref?.ref !== `refs/heads/${expectedBase}` || ref.object?.type !== "commit" || ref.object.sha !== live.baseRefOid)
      throw new Error("Live base is unavailable or differs from the integrated commit");
  }
  // Nona forbids trailers. GitHub otherwise derives co-authors from legacy branch commits.
  // Keep the PR description and its closing references intact on GitHub.
  const body = isNonaTarget(config.repo) && method === "squash"
    ? ["--body", `See #${pr.number} for implementation and validation details.`] : [];
  await gh("pr", "merge", String(pr.number), "-R", config.repo, `--${method}`, "--match-head-commit", pr.headRefOid, ...body);
}

/** Compare the complete REST file inventory to the pinned PR's changed_files count.
 * The GitHub API returns at most 3000 files. A partial inventory cannot select CI. */
export async function pullRequestCILabels(issue: Issue, number: number, count: number): Promise<string[]> {
  if (!Number.isSafeInteger(count) || count < 0 || count > 3000) throw new Error("PR changed-file count unavailable or exceeds API limit");
  const rows = await gh("api", "--paginate", `repos/${config.repo}/pulls/${number}/files?per_page=100`,
    "--jq", ".[] | {filename,previous_filename}");
  const files = rows.split("\n").filter(Boolean).map(line => JSON.parse(line));
  if (files.length !== count || new Set(files.map(f => f?.filename)).size !== count ||
    !files.every(f => typeof f?.filename === "string" && f.filename.length &&
      (f.previous_filename == null || (typeof f.previous_filename === "string" && f.previous_filename.length))))
    throw new Error("Incomplete PR file inventory");
  return ciLabels(issue, files.flatMap(f => f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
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

export async function priorityBuildRunning(): Promise<boolean> {
  const runs = JSON.parse(await gh("run", "list", "-R", config.repo, "--event", "push", "--limit", "100", "--json", "status,headBranch"));
  return runs.some((r: any) => r.status !== "completed" && (r.headBranch === "main" || /^v\d/.test(r.headBranch)));
}

interface FailedJobRetry {
  runId: number;
  jobIds: number[];
}

// A rerun uses the original event payload and can cancel a newer label-triggered
// validation on the same commit. run_number stays stable across attempts.
async function latestAttempt(sha: string, id: number, attempt: number, conclusion?: string): Promise<boolean> {
  const pages = await maintenanceAPI("--paginate", "--slurp",
    `repos/${config.repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`);
  if (!Array.isArray(pages) || !pages.length || pages.some(p => !Array.isArray(p?.workflow_runs) ||
      p.total_count !== pages[0].total_count)) throw new Error("Incomplete workflow inventory");
  const runs = pages.flatMap(p => p.workflow_runs);
  if (runs.length !== pages[0].total_count || new Set(runs.map(r => r.id)).size !== runs.length ||
      runs.some(r => r.head_sha !== sha || !Number.isSafeInteger(r.id) || !Number.isSafeInteger(r.workflow_id) ||
        !Number.isSafeInteger(r.run_number) || !r.event || !r.head_branch))
    throw new Error("Incomplete workflow inventory");
  const current = runs.find(r => r.id === id);
  return !!current && current.status === "completed" && current.run_attempt === attempt &&
    (conclusion === undefined || current.conclusion === conclusion) &&
    !runs.some(r => r.workflow_id === current.workflow_id && r.event === current.event &&
      r.head_branch === current.head_branch && r.run_number > current.run_number && r.conclusion !== "skipped");
}

/** Find failed jobs of an original, completed Actions attempt on this exact PR head.
 * After one retry, a persistent failure needs a diagnosis rather than another replay. */
export async function failedJobRetryPlan(pr: PrInfo): Promise<FailedJobRetry[]> {
  const runIds = new Set<number>();
  for (const check of pr.statusCheckRollup ?? []) {
    if (!isFailed(check)) continue;
    const match = String(check.detailsUrl ?? check.targetUrl ?? "").match(/\/actions\/runs\/(\d+)(?:\/|$)/);
    if (match) runIds.add(Number(match[1]));
  }
  const retries: FailedJobRetry[] = [];
  for (const runId of runIds) {
    const run = await maintenanceAPI(`repos/${config.repo}/actions/runs/${runId}`);
    if (run.id !== runId || run.head_sha !== pr.headRefOid || run.run_attempt !== 1 || run.status !== "completed") continue;
    const pages = await maintenanceAPI("--paginate", "--slurp", `repos/${config.repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`);
    if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page.jobs) ||
      page.total_count !== pages[0].total_count)) throw new Error("Incomplete failed-job inventory");
    const jobs = pages.flatMap(page => page.jobs);
    if (jobs.length !== pages[0].total_count || new Set(jobs.map(job => job.id)).size !== jobs.length ||
      jobs.some(job => !Number.isSafeInteger(job.id) || job.run_id !== runId || job.status !== "completed"))
      throw new Error("Incomplete failed-job inventory");
    const bad = jobs.filter(job => isFailed(job));
    if (bad.length && await latestAttempt(pr.headRefOid, runId, 1))
      retries.push({ runId, jobIds: bad.map(job => job.id) });
  }
  return retries;
}

/** Restart only the failed jobs, preserving successful jobs from the original attempt. */
export async function rerunFailedJobs(pr: PrInfo, beforeRetry: () => Promise<void>): Promise<number> {
  const plans = await failedJobRetryPlan(pr);
  let count = 0;
  for (const plan of plans) {
    await beforeRetry();
    // Recheck the attempt after the ownership verification, so a concurrent
    // retry or a new attempt cannot lead to a second dispatch.
    if (!await latestAttempt(pr.headRefOid, plan.runId, 1)) continue;
    if (plan.jobIds.length === 1)
      await gh("api", "-X", "POST", `repos/${config.repo}/actions/jobs/${plan.jobIds[0]}/rerun`);
    else
      await gh("run", "rerun", String(plan.runId), "-R", config.repo, "--failed");
    count += plan.jobIds.length;
  }
  return count;
}

/** Re-run the cancelled workflow runs of a commit; returns how many were restarted. */
export async function rerunCancelled(sha: string, beforeRetry?: () => Promise<void>): Promise<number> {
  const runs = JSON.parse(await gh("run", "list", "-R", config.repo, "--commit", sha, "--limit", "50", "--json", "databaseId,conclusion,workflowName,attempt"));
  const latest = new Map<string, any>(); // gh lists newest first: only the latest run per workflow counts
  for (const r of runs) if (!latest.has(r.workflowName)) latest.set(r.workflowName, r);
  let n = 0;
  for (const r of latest.values()) {
    if (r.conclusion === "cancelled") {
      await beforeRetry?.();
      if (!await latestAttempt(sha, r.databaseId, r.attempt, r.conclusion)) continue;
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
    await beforeRetry?.();
    if (!await latestAttempt(sha, r.databaseId, r.attempt, r.conclusion)) continue;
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

export async function commentPR(prNumber: number, body: string): Promise<void> {
  await gh("pr", "comment", String(prNumber), "-R", config.repo, "--body", body);
}

export async function countPRComments(prNumber: number, needle: string): Promise<number> {
  const out = await gh("api", "--paginate", `repos/${config.repo}/issues/${prNumber}/comments?per_page=100`,
    "--jq", `[.[] | select(.body | contains("${needle}"))] | length`);
  return out.split("\n").filter(Boolean).reduce((a, b) => a + Number(b), 0);
}

/** Merge commit of the merged PR that closed this issue, if any. */
export async function closingMergeCommit(issueNumber: number, base: string): Promise<string | null> {
  const prs = JSON.parse(await gh("issue", "view", String(issueNumber), "-R", config.repo, "--json", "closedByPullRequestsReferences",
    "--jq", ".closedByPullRequestsReferences"));
  if (!Array.isArray(prs)) throw new Error("Closing PR inventory is unavailable");
  const commits = new Set<string>();
  for (const p of prs) {
    if (`${p?.repository?.owner?.login}/${p?.repository?.name}`.toLowerCase() !== config.repo.toLowerCase()) continue;
    const info = JSON.parse(await gh("pr", "view", String(p.number), "-R", config.repo, "--json", "state,baseRefName,mergeCommit"));
    if (info.state !== "MERGED" || info.baseRefName !== base) continue;
    if (!/^[a-f\d]{40}$/i.test(info.mergeCommit?.oid ?? "")) throw new Error("Merged release PR commit unavailable");
    commits.add(info.mergeCommit.oid);
  }
  if (commits.size > 1) throw new Error("Multiple closing release PR commits require an operator decision");
  return [...commits][0] ?? null;
}

/** New attempts write a verified no-change receipt only after confirming closure.
 * A generic done label also means "opened a PR", and carries no verified SHA. */
export async function verifiedReleaseHead(issue: number, milestone: Milestone, base: string): Promise<string | null> {
  const endpoint = `repos/${config.repo}/issues/${issue}`;
  const closed = await maintenanceAPI(endpoint);
  if (closed?.number !== issue || closed.state !== "closed" || closed.state_reason !== "completed" ||
    !Number.isFinite(Date.parse(closed.closed_at)) || !Array.isArray(closed.labels) ||
    !closed.labels.some((l: any) => l?.name === labels.done) ||
    closed.labels.some((l: any) => !l?.name || [labels.wip, labels.failed, config.claimLabel].includes(l.name)) ||
    closed.milestone?.number !== milestone.number || closed.milestone?.title !== milestone.title) return null;
  const login = await gh("api", "user", "--jq", ".login");
  const comments = await gh("api", "--paginate", endpoint + "/comments?per_page=100", "--jq",
    '.[] | select(.body | contains("<!-- nona-status ")) | {body,author:.user.login}');
  const last = comments.split("\n").filter(Boolean).at(-1);
  if (!last) return null;
  const comment = JSON.parse(last);
  if (!login || comment.author?.toLowerCase() !== login.toLowerCase() || typeof comment.body !== "string") return null;
  const marker = comment.body.slice(comment.body.lastIndexOf(MARKER));
  const match = /^<!-- nona-status (\{[^\n]*\}) -->\s*$/.exec(marker);
  if (!match) return null;
  const s = JSON.parse(match[1]);
  if (s.state !== "done" || s.phase !== "verified — no changes needed" || s.repo !== config.repo || s.issue !== issue ||
    s.closedAt !== closed.closed_at || s.milestone !== milestone.number || s.version !== milestone.title || s.base !== base || typeof s.nonce !== "string" ||
    !s.nonce || !/^[a-f\d]{40}$/i.test(s.verifiedHead ?? "")) return null;
  return s.verifiedHead;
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
    if (!me.trim()) throw new Error("Authenticated GitHub login is unavailable");
    trusted = new Set([me, ...config.trustedUsers]);
  }
  return trusted;
}

export interface Approval { id: number; login: string; body: string }

const AWAIT_MARK = "🤖 nona: waiting for approval";

/**
 * An issue may be worked on if a trusted user wrote it, or a trusted user commented the approve
 * command on it (only comments by trusted users count). Otherwise ask once for approval.
 */
export async function isAuthorized(issue: Issue, notify = true): Promise<{ ok: boolean; why: string; approval?: Approval }> {
  const t = await trustedUsers();
  const author = issue.author?.login?.toLowerCase() ?? "";
  if (t.has(author)) return { ok: true, why: `author ${author}` };
  const out = await gh("api", "--paginate", `repos/${config.repo}/issues/${issue.number}/comments?per_page=100`,
    "--jq", ".[] | {id, user: {login: .user.login}, body}");
  const comments: { id: number; user: { login: string }; body: string }[] = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const cmd = config.approveCommand.trim().toLowerCase();
  const approver = comments.find(c => Number.isSafeInteger(c.id) && c.id > 0 &&
    t.has(c.user?.login?.toLowerCase()) && cmd && c.body.trim().split(/\r?\n/, 1)[0].trim().toLowerCase() === cmd);
  if (approver) return { ok: true, why: `approved by ${approver.user.login}`,
    approval: { id: approver.id, login: approver.user.login, body: approver.body } };
  if (notify && !comments.some((c) => c.body.includes(AWAIT_MARK))) {
    await comment(issue, `${AWAIT_MARK}. @${issue.author?.login ?? "author"} is not on the trusted list, so the harness will not work on this until a maintainer comments \`${config.approveCommand}\`.`).catch(() => {});
  }
  return { ok: false, why: `author ${author || "?"} is not trusted and no approval yet` };
}
