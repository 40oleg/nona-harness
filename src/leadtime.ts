// Lead time of an issue: from the moment it was opened until a tagged version that contains it is
// released (not merely merged into the base branch). Recorded when the harness tags a version.
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export interface LeadTime {
  number: number;
  title: string;
  createdAt: string;
  ms: number;
}

/** "3d 4h", "5h 12m", "42m". */
export function fmtDuration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${min}m`;
  return `${min}m`;
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const k = Math.floor(s.length / 2);
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
}

export function leadTimes(issues: { number: number; title: string; createdAt: string }[], releasedAt: number): LeadTime[] {
  return issues
    .filter((i) => i.createdAt)
    .map((i) => ({ number: i.number, title: i.title, createdAt: i.createdAt, ms: releasedAt - Date.parse(i.createdAt) }))
    .sort((a, b) => b.ms - a.ms);
}

export function summary(tag: string, lt: LeadTime[]): string {
  if (!lt.length) return `${tag}: no issues`;
  const xs = lt.map((x) => x.ms);
  return `${tag}: ${lt.length} issue(s), lead time median ${fmtDuration(median(xs))}, max ${fmtDuration(Math.max(...xs))} (#${lt[0].number}), min ${fmtDuration(Math.min(...xs))}`;
}

/** Markdown table for the release issue comment. */
export function markdown(tag: string, releasedAt: number, lt: LeadTime[]): string {
  const rows = lt.map((x) => `| #${x.number} | ${x.title.replace(/\|/g, "\\|").slice(0, 90)} | ${x.createdAt.slice(0, 16).replace("T", " ")} | ${fmtDuration(x.ms)} |`);
  return [
    `**Lead time** (issue opened → released in \`${tag}\` at ${new Date(releasedAt).toISOString().slice(0, 16).replace("T", " ")} UTC)`,
    "",
    summary(tag, lt),
    "",
    "| Issue | Title | Opened (UTC) | Lead time |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Appends one row per issue to <workDir>/leadtime.csv (version,issue,created_at,released_at,hours,title). */
export function record(tag: string, releasedAt: number, lt: LeadTime[]): string {
  mkdirSync(config.workDir, { recursive: true });
  const file = join(config.workDir, "leadtime.csv");
  if (!existsSync(file)) appendFileSync(file, "version,issue,created_at,released_at,hours,title\n");
  const rel = new Date(releasedAt).toISOString();
  const csv = (s: string) => `"${s.replace(/"/g, '""')}"`;
  appendFileSync(file, lt.map((x) => `${tag},${x.number},${x.createdAt},${rel},${(x.ms / 3600000).toFixed(1)},${csv(x.title)}\n`).join(""));
  return file;
}
