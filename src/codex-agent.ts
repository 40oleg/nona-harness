import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentResult, RunOptions } from "./agent.js";
import { config } from "./config.js";
import { touch } from "./log.js";

/** Stop the agent's process group/tree, including foreground commands it owns. */
async function terminateTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore", timeout: 5000,
      });
      killer.once("error", () => { child.kill(); resolve(); });
      killer.once("close", () => resolve());
    });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    await new Promise((resolve) => setTimeout(resolve, 150));
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already reaped */ }
  }
}

function classify(result: AgentResult, message: string): void {
  if (/rate[_ -]?limit|usage limit|quota exceeded|too many requests|\b429\b/i.test(message)) {
    result.stop = "rate_limit";
    result.error = "rate_limit";
  } else if (/model.*(?:not found|not supported|does not exist|unavailable)|model_not_found/i.test(message)) {
    result.error = "model_not_found";
  } else if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|network is unreachable|unable to connect/i.test(message)) {
    result.stop = "network";
    result.error = "network";
  }
}

/** Codex JSONL differs from Claude stream-json; only a completed successful turn is accepted. */
export async function runCodex(o: RunOptions, signal: AbortSignal): Promise<AgentResult> {
  const result: AgentResult = { ok: false, text: "", costUsd: 0, costKnown: false, turns: 0 };
  if (signal.aborted) return { ...result, text: "Codex run aborted before launch", error: "aborted" };
  const directory = mkdtempSync(join(tmpdir(), "nona-codex-"));
  const output = join(directory, "last-message.txt");
  const args = [
    ...config.codexArgs, "exec", "--json", "--ephemeral", "--color", "never",
    "--sandbox", o.readOnly ? "read-only" : "workspace-write",
    ...config.codexConfig.flatMap((entry) => ["-c", entry]),
    "-c", 'approval_policy="never"', "-c", "features.multi_agent=false",
    "--output-last-message", output,
    ...(o.model ? ["--model", o.model] : []), "-",
  ];
  try {
    return await new Promise<AgentResult>((resolve) => {
      const child = spawn(config.codexBin, args, {
        cwd: o.cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true, detached: process.platform !== "win32",
      });
      let completed = false, protocolError = "", failure = "", stderr = "", lastMessage = "";
      let spawnError: Error | undefined;
      let stopping: Promise<void> | undefined;
      let aborted = false;
      const abort = () => {
        if (aborted) return;
        aborted = true;
        stopping = terminateTree(child);
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-2000); });
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") spawnError ??= error;
      });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        if (!line.trim()) return;
        let message: any;
        try { message = JSON.parse(line); } catch { protocolError ||= "Invalid Codex JSON protocol"; return; }
        if (!message || typeof message !== "object" || typeof message.type !== "string") {
          protocolError ||= "Invalid Codex JSON protocol event";
          return;
        }
        if (message.type === "turn.started") result.turns++;
        else if (message.type === "turn.completed") {
          completed = true;
          if (message.usage && typeof message.usage === "object")
            result.usage = Object.fromEntries(Object.entries(message.usage)
              .filter((entry): entry is [string, number] =>
                typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0));
        } else if (message.type === "turn.failed" || message.type === "error") {
          const text = typeof message.error?.message === "string" ? message.error.message
            : typeof message.message === "string" ? message.message : "";
          failure ||= text.trim() || "Codex turn failed";
        } else if (message.type === "item.completed" && message.item?.type === "agent_message") {
          if (typeof message.item.text === "string") lastMessage = message.item.text;
        }
        const event = String(message.item?.type ?? message.type ?? "event");
        touch(o.issue, o.label + ": " + event);
        if (message.type === "item.started") o.log.info(o.label + " · " + event);
      });
      child.once("error", (error) => { spawnError = error; });
      child.once("close", async (code, exitSignal) => {
        signal.removeEventListener("abort", abort);
        lines.close();
        await stopping;
        let finalMessage = lastMessage;
        try { finalMessage = readFileSync(output, "utf8"); } catch { /* event fallback */ }
        if (aborted) {
          result.text = "Codex run aborted";
          result.error = "aborted";
        } else if (spawnError) {
          result.text = spawnError.message;
          result.error = "spawn_error";
        } else if (failure) {
          result.text = failure;
          classify(result, failure);
        } else if (code !== 0) {
          result.text = "Codex exited with code " + code + (exitSignal ? " (" + exitSignal + ")" : "")
            + (stderr.trim() ? ": " + stderr.trim() : "");
          classify(result, result.text);
        } else if (protocolError || !completed) {
          result.text = protocolError || "Incomplete Codex protocol: no completed turn";
          result.error = "protocol_error";
        } else {
          result.ok = true;
          result.text = finalMessage;
        }
        resolve(result);
      });
      child.stdin.end(o.prompt);
    });
  } finally {
    rmSync(output, { force: true });
    rmdirSync(directory);
  }
}
