import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { config } from "./config.js";
import { runCodex } from "./codex-agent.js";
import { AgentCleanupError, waitForAgentExit } from "./agent-process.js";
import { addCost, fmtDuration, touch, type IssueLog } from "./log.js";

/**
 * api          — Agent SDK, billed to ANTHROPIC_API_KEY (Console credits).
 * subscription — `claude -p` CLI with the local claude.ai login (Pro/Max limits), no API key.
 * codex        — `codex exec` CLI with its saved login; token usage without invented dollar cost.
 */
export type AuthMode = "api" | "subscription" | "codex";

export interface AgentResult {
  ok: boolean;
  /** Final assistant text (or the error text). */
  text: string;
  costUsd: number;
  /** False when only tokens, not dollar charges, are available. */
  costKnown?: boolean;
  usage?: Record<string, number>;
  turns: number;
  /** billing: API credits ran out. rate_limit: usage limit hit. network: API / GitHub unreachable. */
  stop?: "billing" | "rate_limit" | "network";
  /** Raw error kind reported by the agent (rate_limit, model_not_found, …). */
  error?: string;
  /** When the rate limit resets (ms since epoch), if known. */
  resetsAt?: number;
  timedOut?: boolean;
}

export interface RunOptions {
  issue: number;
  log: IssueLog;
  /** Short label for logs, e.g. "plan", "impl 2/3", "review". */
  label: string;
  prompt: string;
  cwd: string;
  model: string;
  mode: AuthMode;
  /** Planner / reviewer: no file-editing tools. */
  readOnly?: boolean;
  maxTurns?: number;
  signal: AbortSignal;
}

/** Claude Code settings applied to every agent. */
function agentSettings(): Record<string, unknown> {
  return config.agentAttribution ? {} : { attribution: { commit: "", pr: "", sessionUrl: false }, includeCoAuthoredBy: false };
}

/** Transient connectivity failures: retry later instead of failing the issue. */
export const NETWORK_TEXT = /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|Can't reach the API server|error connecting to api\.github\.com|Could not resolve host|TLS handshake timeout|unable to access 'https:\/\/github\.com|network is unreachable|getaddrinfo|timed out after \d+s \(network/i;

const BILLING_TEXT = /credit balance is too low|insufficient credits|billing_error/i;
const READ_ONLY_DENY = ["Edit", "Write", "NotebookEdit"];
/**
 * A headless agent that starts a background task (Bash run_in_background, Monitor) ends its turn
 * waiting for a notification and then sits idle until the agent timeout (seen: ci-fix idle 1h+).
 * Deny those tools and let foreground commands run long instead.
 */
const ALWAYS_DENY = ["Monitor"];
const AGENT_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  BASH_MAX_TIMEOUT_MS: String(60 * 60_000),
};

function deniedTools(o: RunOptions): string[] {
  return [...ALWAYS_DENY, ...(o.readOnly ? READ_ONLY_DENY : [])];
}

function oneLine(s: unknown, max = 110): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

function describeTool(block: any): string {
  const i = block.input ?? {};
  const detail = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description ?? i.prompt ?? "";
  return detail ? `${block.name}: ${oneLine(detail)}` : block.name;
}

/** Folds the stream of SDK / stream-json messages (same shape in both modes) into a result. */
class Tracker {
  r: AgentResult = { ok: false, text: "", costUsd: 0, turns: 0 };
  private receivedResult = false;
  private protocolError = "";
  private streamError = "";
  constructor(private o: RunOptions) {}

  invalid(reason: string): void {
    this.protocolError ||= "Invalid Claude protocol: " + reason;
  }

  private event(desc: string, toConsole = true): void {
    touch(this.o.issue, `${this.o.label}: ${desc}`);
    if (toConsole) this.o.log.info(`${this.o.label} · ${desc}`);
  }

  feed(msg: any): void {
    if (typeof msg?.type !== "string") return this.invalid("missing event type");
    if (msg.type === "error" || (msg.type === "assistant" && msg.error)) {
      const kind = typeof msg.error === "string" ? msg.error : msg.error?.type;
      const detail = msg.error?.message ?? msg.message;
      this.r.error ??= typeof kind === "string" && kind ? kind : "agent_error";
      this.streamError ||= typeof detail === "string" && detail.trim() ? detail : this.r.error;
      if (kind === "billing_error") this.r.stop = "billing";
      if (kind === "rate_limit" || kind === "rate_limit_error") {
        this.r.stop ??= "rate_limit";
        this.r.error = "rate_limit";
      }
      this.event(`agent error: ${this.r.error}`);
    }
    if (msg.type === "assistant") {
      for (const block of msg.message?.content ?? []) {
        if (block.type === "tool_use") this.event(describeTool(block));
        else if (block.type === "text" && block.text?.trim()) this.event(`💬 ${oneLine(block.text, 140)}`);
      }
    } else if (msg.type === "user") {
      this.event("tool result", false); // keeps the heartbeat fresh without flooding the console
    } else if (msg.type === "rate_limit_event") {
      const info = msg.rate_limit_info ?? {};
      if (info.status === "rejected") {
        this.r.stop ??= "rate_limit";
        this.r.error ??= "rate_limit";
        if (Number.isFinite(info.resetsAt) && info.resetsAt * 1000 > Date.now())
          this.r.resetsAt = info.resetsAt * 1000;
        this.event(`rate limit rejected (${info.rateLimitType ?? "?"})`);
      } else if (info.status === "allowed_warning") {
        this.event(`rate limit warning (${info.rateLimitType ?? "?"})`);
      }
    } else if (msg.type === "result") {
      if (this.receivedResult) return this.invalid("multiple result events");
      this.receivedResult = true;
      if (Number.isFinite(msg.total_cost_usd) && msg.total_cost_usd >= 0) this.r.costUsd = msg.total_cost_usd;
      else this.r.costKnown = false;
      if (Number.isSafeInteger(msg.num_turns) && msg.num_turns >= 0) this.r.turns = msg.num_turns;
      if (msg.is_error !== undefined && typeof msg.is_error !== "boolean") return this.invalid("invalid error flag");
      if (msg.subtype === "success") {
        if (typeof msg.result !== "string" || !msg.result.trim()) return this.invalid("empty or invalid final answer");
        this.r.ok = !msg.is_error;
        this.r.text = msg.result;
      } else {
        const details = Array.isArray(msg.errors) ? msg.errors.filter((s: unknown) => typeof s === "string").join("\n") : "";
        this.r.text = `Agent stopped: ${msg.subtype}` + (details ? "\n" + details : "");
      }
    }
  }

  finish(err?: unknown): AgentResult {
    if (!this.receivedResult && !err && !this.r.error) this.invalid("missing result event");
    if (this.streamError) this.r.text = this.r.ok || !this.r.text ? this.streamError : `${this.streamError}\n${this.r.text}`;
    if (this.protocolError) {
      this.r.error ??= "protocol_error";
      this.r.text = this.protocolError;
    }
    if (this.r.error || this.r.stop) this.r.ok = false;
    if (err) {
      this.r.ok = false;
      const cause = String((err as any)?.message ?? err);
      this.r.text = this.r.text ? `${cause}\n${this.r.text}` : cause;
    }
    if (!this.r.ok && BILLING_TEXT.test(this.r.text)) this.r.stop = "billing";
    if (!this.r.ok && !this.r.stop && NETWORK_TEXT.test(this.r.text)) this.r.stop = "network";
    return this.r;
  }
}

async function runSdk(o: RunOptions, abortController: AbortController, t: Tracker): Promise<void> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  if (abortController.signal.aborted) throw new Error("Claude run aborted before launch");
  const run = query({
    prompt: o.prompt,
    options: {
      cwd: o.cwd,
      abortController,
      model: o.model,
      maxTurns: o.maxTurns ?? config.maxTurns,
      systemPrompt: { type: "preset", preset: "claude_code" },
      // Pick up the target repo's CLAUDE.md / .claude settings.
      settingSources: ["project"],
      settings: agentSettings() as any,
      env: { ...process.env, ...AGENT_ENV },
      disallowedTools: deniedTools(o),
      // Unattended: the agent runs in an isolated worktree with no human to approve tools.
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    },
  });
  for await (const msg of run) t.feed(msg);
  if (abortController.signal.aborted) throw new Error("Claude run aborted");
}

async function runCli(o: RunOptions, signal: AbortSignal, t: Tracker): Promise<void> {
  const args = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--model", o.model,
    "--max-turns", String(o.maxTurns ?? config.maxTurns),
    "--dangerously-skip-permissions",
    "--settings", JSON.stringify(agentSettings()),
    "--disallowedTools", deniedTools(o).join(","),
  ];
  // Without an API key in the env the CLI falls back to the claude.ai login.
  const env = { ...process.env, ...AGENT_ENV };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;

  if (signal.aborted) throw new Error("Claude run aborted before launch");
  const child = spawn(config.claudeBin, args, { cwd: o.cwd, env, stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true, detached: process.platform !== "win32" });
  let spawnError: Error | undefined;
  child.stdin.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") spawnError ??= e; });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-8000);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    try {
      t.feed(JSON.parse(line));
    } catch {
      t.invalid("malformed stream event");
    }
  });
  child.once("error", (e) => { spawnError = e; });
  const exited = waitForAgentExit(child, signal);
  child.stdin.end(o.prompt);
  const { code, exitSignal } = await exited;
  if (signal.aborted) throw new Error("Claude run aborted");
  if (spawnError) throw spawnError;
  if (code !== 0) throw new Error(`claude exited with ${exitSignal ?? "code " + code}: ${stderr.trim()}`);
}

/** Run one agent to completion (or timeout / abort) and report what happened. */
export async function runAgent(o: RunOptions): Promise<AgentResult> {
  const t = new Tracker(o);
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  o.signal.addEventListener("abort", onAbort, { once: true });
  if (o.signal.aborted) abortController.abort();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    o.log.warn(`${o.label} · timed out after ${config.agentTimeoutMin} min — aborting`);
    abortController.abort();
  }, config.agentTimeoutMin * 60_000);

  const started = Date.now();
  o.log.info(`${o.label} · start [${o.model || "configured default"}] (${o.mode}${o.readOnly ? ", read-only" : ""})`);
  let err: unknown;
  let codexResult: AgentResult | undefined;
  try {
    if (config.provider === "codex") codexResult = await runCodex(o, abortController.signal);
    else if (o.mode === "api") await runSdk(o, abortController, t);
    else await runCli(o, abortController.signal, t);
  } catch (e) {
    err = e;
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener("abort", onAbort);
  }
  const r = codexResult ?? t.finish(err);
  if (err instanceof AgentCleanupError) r.error = "cleanup_failed";
  if (config.provider === "codex") r.costKnown = false;
  if (timedOut) {
    r.ok = false;
    const timeout = `timed out after ${config.agentTimeoutMin} min`;
    r.text = r.error === "cleanup_failed" ? `${timeout}; ${r.text}` : timeout;
  }
  r.timedOut = timedOut;
  addCost(o.issue, r.costUsd);
  const extra = r.stop ? ` stop=${r.stop}` : r.error ? ` error=${r.error}` : "";
  (r.ok ? o.log.info : o.log.warn)(
    `${o.label} · done ok=${r.ok} turns=${r.turns} ${fmtDuration(Date.now() - started)} ${r.costKnown === false ? "cost=unreported" : "$" + r.costUsd.toFixed(2)}${extra}`,
  );
  return r;
}
