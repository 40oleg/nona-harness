import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertWorkDirectory, config } from "./config.js";
import type { Activity } from "./log.js";

// This is display data only. It never grants ownership or authorizes work.
const directory = () => join(config.workDir, "local-activity");
const interval = 5_000;
const phases = ["plan", "impl", "review", "fix", "read-only", "work"];
const events = ["turn.started", "command_execution", "file_change", "agent_message", "reasoning"];

export function reportTurn(issue: number, child: number, label: string, readOnly: boolean) {
  const dir = directory();
  const file = join(dir, randomUUID() + ".json");
  const remove = (path: string) => {
    try { assertWorkDirectory(dir); unlinkSync(path); } catch { /* stale records expire */ }
  };
  const phase = /^(plan|impl|review|fix)\b/i.exec(label)?.[1].toLowerCase() ?? (readOnly ? "read-only" : "work");
  const started = Date.now();
  const effort = config.codexConfig.filter(s => /^model_reasoning_effort\s*=/.test(s)).at(-1);
  const xhigh = !!effort && /^model_reasoning_effort\s*=\s*"xhigh"$/.test(effort);
  let last = started, event = "turn.started";
  function refresh() {
    try {
      assertWorkDirectory(dir);
      mkdirSync(dir, { recursive: true });
      const row = { repo: config.repo, issue, owner: process.pid, child, phase, xhigh, started, last, event, at: Date.now() };
      writeFileSync(file + ".tmp", JSON.stringify(row), { flag: "wx", mode: 0o600 });
      try { renameSync(file + ".tmp", file); }
      catch { remove(file + ".tmp"); }
    } catch { /* telemetry must not interrupt a turn */ }
  }
  refresh();
  const timer = setInterval(refresh, interval);
  timer.unref();
  return {
    touch(kind: string) { last = Date.now(); event = events.includes(kind) ? kind : ""; },
    close() {
      clearInterval(timer);
      remove(file);
    },
  };
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function standaloneWorkers(now = Date.now()): Activity[] {
  const dir = directory();
  const workers: Activity[] = [];
  let files: string[];
  try { assertWorkDirectory(dir); files = readdirSync(dir); } catch { return []; }
  for (const name of files) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
    try {
      const file = join(dir, name);
      const info = lstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024) continue;
      const row = JSON.parse(readFileSync(file, "utf8"));
      const { repo, issue, owner, child, phase, started, last, at } = row;
      if (repo !== config.repo || owner === process.pid || owner === child ||
          !Number.isSafeInteger(issue) || issue <= 0 || !phases.includes(phase) ||
          ![started, last, at].every(Number.isSafeInteger) || started <= 0 || started > last || last > at ||
          at > now || now - at > 3 * interval || !alive(owner) || !alive(child)) continue;
      workers.push({ issue, phase, model: row.xhigh === true ? "Codex · xhigh" : "Codex",
        startedAt: started, phaseStartedAt: started, lastEventAt: last,
        lastEvent: events.includes(row.event) ? row.event : "", costUsd: 0 });
    } catch { /* A completed turn can disappear during the scan. */ }
  }
  return workers;
}
