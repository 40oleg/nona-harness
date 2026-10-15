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
  await comment(issue, "🤖 nona picked this up and is working on it.");
}

export async function markDone(issue: Issue, prUrl: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo,
    "--remove-label", labels.wip, "--add-label", labels.done);
  await comment(issue, `🤖 nona opened ${prUrl}`);
}

export async function markFailed(issue: Issue, reason: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo,
    "--remove-label", labels.wip, "--add-label", labels.failed);
  await comment(issue, `🤖 nona could not solve this.\n\n\`\`\`\n${reason.slice(0, 3000)}\n\`\`\``);
}

/** Put the issue back in the queue (harness stopped, credits or limits ran out). */
export async function release(issue: Issue, note?: string): Promise<void> {
  await gh("issue", "edit", String(issue.number), "-R", config.repo, "--remove-label", labels.wip);
  if (note) await comment(issue, note);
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
