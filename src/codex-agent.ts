import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentResult, RunOptions } from "./agent.js";
import { AgentCleanupError, waitForAgentExit } from "./agent-process.js";
import { config } from "./config.js";
import { touch } from "./log.js";
import { reportTurn } from "./local-activity.js";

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

// The CLI emits numbered retry notices as error events, including multi-line
// transport details. A failed turn or any other error remains terminal.
function reconnectNotice(text: string): boolean {
  const match = /^Reconnecting\.\.\. ([1-9]\d*)\/([1-9]\d*)(?: \([\s\S]*\))?$/.exec(text);
  return !!match && Number.isSafeInteger(Number(match[2])) && Number(match[1]) <= Number(match[2]);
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
    const child = spawn(config.codexBin, args, {
      cwd: o.cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, detached: process.platform !== "win32",
    });
    let inTurn = false, protocolError = "", failure = "", stderr = "", lastMessage = "";
    let reconnect = "", recovered = false;
    let spawnError: Error | undefined;
    child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-2000); });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") spawnError ??= error;
    });
    const lines = createInterface({ input: child.stdout });
    let report: ReturnType<typeof reportTurn> | undefined;
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let message: any;
      try { message = JSON.parse(line); } catch { protocolError ||= "Invalid Codex JSON protocol"; return; }
      if (!message || typeof message !== "object" || typeof message.type !== "string") {
        protocolError ||= "Invalid Codex JSON protocol event";
        return;
      }
      if (message.type === "turn.started") {
        if (config.dashboard && child.pid && !report && !protocolError)
          report = reportTurn(o.issue, child.pid, o.label, !!o.readOnly);
        if (inTurn) protocolError ||= "Invalid Codex protocol: overlapping turns";
        inTurn = true;
        lastMessage = "";
        recovered = false;
        result.turns++;
      } else if (message.type === "turn.completed") {
        if (!inTurn) protocolError ||= "Invalid Codex protocol: completion without a turn";
        if (reconnect) {
          if (!lastMessage.trim()) failure ||= reconnect;
          else recovered = true;
          reconnect = "";
        }
        inTurn = false;
        if (message.usage && typeof message.usage === "object")
          result.usage = Object.fromEntries(Object.entries(message.usage)
            .filter((entry): entry is [string, number] =>
              typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0));
      } else if (message.type === "turn.failed" || message.type === "error") {
        const text = typeof message.error?.message === "string" ? message.error.message
          : typeof message.message === "string" ? message.message : "";
        if (inTurn && message.type === "error" && reconnectNotice(text.trim())) {
          // Neither a pre-disconnect progress message nor a stale output file
          // can confirm recovery. Require fresh text in this same turn.
          reconnect = text.trim();
          lastMessage = "";
          o.log.info(o.label + " · reconnecting, waiting for a fresh answer");
        } else failure ||= text.trim() || "Codex turn failed";
      } else if (message.type === "item.completed" && message.item?.type === "agent_message") {
        if (!inTurn || typeof message.item.text !== "string") protocolError ||= "Invalid Codex protocol: unexpected agent message";
        else lastMessage = message.item.text;
      }
      const event = String(message.item?.type ?? message.type ?? "event");
      if (message.type === "turn.completed" || message.type === "turn.failed") {
        report?.close();
        report = undefined;
      } else report?.touch(event);
      touch(o.issue, o.label + ": " + event);
      if (message.type === "item.started") o.log.info(o.label + " · " + event);
    });
    child.once("error", (error) => { spawnError = error; });
    const exited = waitForAgentExit(child, signal);
    child.stdin.end(o.prompt);
    let outcome;
    try {
      outcome = await exited;
    } catch (error) {
      if (!(error instanceof AgentCleanupError)) throw error;
      result.error = "cleanup_failed";
      result.text = error.message;
      return result;
    } finally {
      report?.close();
      lines.close();
    }
    const { code, exitSignal } = outcome;
    let finalMessage = lastMessage;
    try { finalMessage = readFileSync(output, "utf8"); } catch { /* event fallback */ }
    if (signal.aborted) {
      result.text = "Codex run aborted";
      result.error = "aborted";
    } else if (spawnError) {
      result.text = spawnError.message;
      result.error = "spawn_error";
    } else if (failure || reconnect) {
      result.text = failure || reconnect;
      classify(result, result.text);
    } else if (code !== 0) {
      result.text = "Codex exited with code " + code + (exitSignal ? " (" + exitSignal + ")" : "")
        + (stderr.trim() ? ": " + stderr.trim() : "");
      classify(result, result.text);
    } else if (recovered && finalMessage.trim() !== lastMessage.trim()) {
      result.text = "Invalid Codex protocol: final answer differs after reconnect";
      result.error = "protocol_error";
    } else if (protocolError || !result.turns || inTurn || !finalMessage.trim()) {
      result.text = protocolError || "Incomplete Codex protocol: missing completed turn or final answer";
      result.error = "protocol_error";
    } else {
      result.ok = true;
      result.text = finalMessage;
    }
    return result;
  } finally {
    try {
      rmSync(output, { force: true });
      rmdirSync(directory);
    } catch (error) {
      if (result.error !== "cleanup_failed") throw error;
      result.text += ` (temporary output remains in ${directory})`;
    }
  }
}
