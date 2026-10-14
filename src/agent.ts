import { query } from "@anthropic-ai/claude-agent-sdk";
import { config } from "./config.js";
import type { Issue } from "./github.js";

export interface AgentResult {
  ok: boolean;
  summary: string;
  costUsd: number;
  turns: number;
}

function buildPrompt(issue: Issue): string {
  return [
    `You are working in a git checkout of ${config.repo}. Resolve GitHub issue #${issue.number}.`,
    "",
    `Title: ${issue.title}`,
    "",
    "Body:",
    issue.body || "(empty)",
    "",
    "Rules:",
    "- Make the smallest change that fully resolves the issue.",
    "- Run the project's tests / linters if they exist and make them pass.",
    "- Commit your work on the current branch with clear messages. Do NOT push and do NOT open a PR — the harness does that.",
    "- If the issue is unclear or impossible, make no changes and explain why.",
    "- Finish with a short summary of what you changed (it becomes the PR description).",
  ].join("\n");
}

export async function solveIssue(issue: Issue, cwd: string, signal?: AbortSignal): Promise<AgentResult> {
  const abortController = new AbortController();
  signal?.addEventListener("abort", () => abortController.abort(), { once: true });

  const tag = `#${issue.number}`;
  let summary = "";
  let ok = false;
  let costUsd = 0;
  let turns = 0;

  const run = query({
    prompt: buildPrompt(issue),
    options: {
      cwd,
      abortController,
      maxTurns: config.maxTurns,
      ...(config.model ? { model: config.model } : {}),
      systemPrompt: { type: "preset", preset: "claude_code" },
      // Pick up the target repo's CLAUDE.md / .claude settings.
      settingSources: ["project"],
      // Unattended: the agent runs in an isolated worktree with no human to approve tools.
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    },
  });

  for await (const msg of run) {
    if (msg.type === "assistant") {
      for (const block of msg.message.content) {
        if (block.type === "tool_use") console.log(`[${tag}] tool: ${block.name}`);
      }
    } else if (msg.type === "result") {
      costUsd = msg.total_cost_usd;
      turns = msg.num_turns;
      if (msg.subtype === "success" && !msg.is_error) {
        ok = true;
        summary = msg.result;
      } else {
        summary = msg.subtype === "success" ? msg.result : `Agent stopped: ${msg.subtype}`;
      }
    }
  }

  console.log(`[${tag}] agent finished ok=${ok} turns=${turns} cost=$${costUsd.toFixed(2)}`);
  return { ok, summary, costUsd, turns };
}
