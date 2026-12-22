import { appendFileSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { assertWorkDirectory, config } from "./config.js";

const dir = join(config.workDir, "logs");

const pad = (n: number) => String(n).padStart(2, "0");
function stamp(): string {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function dayStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const logDir = dir;

function write(file: string, line: string): void {
  try {
    assertWorkDirectory(dir);
    const path = join(dir, file);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) return;
    // UTF-8 BOM on new files so Windows PowerShell's Get-Content shows "·", "→" etc. correctly.
    if (!info) {
      mkdirSync(dir, { recursive: true });
      appendFileSync(path, "\uFEFF");
    }
    appendFileSync(path, line + "\n");
  } catch {
    /* logging must never break the harness */
  }
}

type Level = "info" | "warn" | "error";

/**
 * Logs to the console, to .nona/logs/nona.log and — when an issue number is given —
 * to .nona/logs/issue-N.log (full history of one issue).
 */
export function log(level: Level, scope: string, msg: string, issue?: number): void {
  const mark = level === "error" ? " ERROR" : level === "warn" ? " WARN" : "";
  const line = `${stamp()}${mark} [${scope}] ${msg}`;
  (level === "info" ? console.log : console.error)(line);
  write("nona.log", `${dayStamp()} ${line}`);
  if (issue !== undefined) write(`issue-${issue}.log`, `${dayStamp()} ${line}`);
}

export function forIssue(issue: number) {
  const scope = `#${issue}`;
  return {
    info: (msg: string) => log("info", scope, msg, issue),
    warn: (msg: string) => log("warn", scope, msg, issue),
    error: (msg: string) => log("error", scope, msg, issue),
  };
}
export type IssueLog = ReturnType<typeof forIssue>;

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${pad(s % 60)}s`;
  return `${Math.floor(m / 60)}h${pad(m % 60)}m`;
}

/** Live state of every issue being worked on — read by the heartbeat. */
export interface Activity {
  issue: number;
  startedAt: number;
  phase: string;
  model: string;
  phaseStartedAt: number;
  lastEventAt: number;
  lastEvent: string;
  costUsd: number;
}
export const activity = new Map<number, Activity>();

export function setPhase(issue: number, phase: string, model = "-"): void {
  const now = Date.now();
  const a = activity.get(issue) ?? {
    issue, startedAt: now, phase, model, phaseStartedAt: now, lastEventAt: now, lastEvent: "start", costUsd: 0,
  };
  Object.assign(a, { phase, model, phaseStartedAt: now, lastEventAt: now, lastEvent: `${phase} started` });
  activity.set(issue, a);
}

export function touch(issue: number, event: string): void {
  const a = activity.get(issue);
  if (a) {
    a.lastEventAt = Date.now();
    a.lastEvent = event;
  }
}

export function addCost(issue: number, usd: number): void {
  const a = activity.get(issue);
  if (a) a.costUsd += usd;
}
