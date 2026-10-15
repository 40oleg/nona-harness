import { hostname } from "node:os";
import { config, labels } from "./config.js";
import { sh } from "./sh.js";

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
}

const gh = (...args: string[]) => sh("gh", args);

/** Open issues with the harness label that nobody is working on yet. */
export async function listFreeIssues(): Promise<Issue[]> {
  const search = [
    `label:"${config.label}"`,
    `-label:"${labels.wip}"`,
    `-label:"${labels.done}"`,
    `-label:"${labels.failed}"`,
    "no:assignee",
  ].join(" ");
  const out = await gh(
    "issue", "list", "-R", config.repo,
    "--state", "open", "--search", search,
    "--json", "number,title,body,url", "--limit", "50",
  );
  const issues = JSON.parse(out || "[]") as Issue[];
  return issues.sort((a, b) => a.number - b.number);
}

/** Open issues still marked as in progress (left behind by a crashed / killed harness). */
export async function listWip(): Promise<Issue[]> {
  const out = await gh(
    "issue", "list", "-R", config.repo, "--state", "open", "--label", labels.wip,
    "--json", "number,title,body,url", "--limit", "50",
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
  ];
  for (const [name, color] of defs) {
    await gh("label", "create", name, "-R", config.repo, "--color", color, "--force");
  }
}

export async function claim(issue: Issue): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo, "--add-label", labels.wip);
  await updateStatus(issue.number, { state: "working", phase: "starting" });
}

// ---- status comment (heartbeat) -------------------------------------------------------------
// One comment per issue, edited in place (edits don't notify watchers). The hidden JSON lets
// another harness instance tell a live run from an abandoned one.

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
      (st.state === "working" ? ` — refreshed every ${config.ghHeartbeatMin} min; if it is older than ${config.staleMin} min the run is considered dead and will be taken over` : ""),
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
    "--remove-label", labels.wip, "--add-label", labels.done);
  await updateStatus(issue.number, { state: "done", phase: "finished", note: `PR: ${prUrl}` }).catch(() => {});
  await comment(issue, `🤖 nona opened ${prUrl}`);
}

export async function markFailed(issue: Issue, reason: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo,
    "--remove-label", labels.wip, "--add-label", labels.failed);
  await updateStatus(issue.number, { state: "failed", phase: "finished" }).catch(() => {});
  await comment(issue, `🤖 nona could not solve this.\n\n\`\`\`\n${reason.slice(0, 3000)}\n\`\`\``);
}

/** Put the issue back in the queue (harness stopped, credits or limits ran out, takeover). */
export async function release(issue: Issue, note?: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo, "--remove-label", labels.wip);
  await updateStatus(issue.number, { state: "released", phase: "back in queue", note }).catch(() => {});
}

export async function comment(issue: Issue, body: string): Promise<void> {
  await gh("issue", "comment", String(issue.number), "-R", config.repo, "--body", body);
}

export async function defaultBranch(): Promise<string> {
  return gh("repo", "view", config.repo, "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name");
}

export async function openPR(issue: Issue, branch: string, base: string, body: string, draft = false): Promise<string> {
  return gh(
    "pr", "create", "-R", config.repo,
    "--head", branch, "--base", base,
    "--title", `[nona] ${issue.title}`,
    "--body", `Closes #${issue.number}\n\n${body}`.slice(0, 60000),
    ...(draft ? ["--draft"] : []),
  );
}
