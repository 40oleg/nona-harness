// Show the harness queue of a repo grouped by version (milestone).
//   node scripts/queue.mjs [owner/repo] [label]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");
const repo = process.argv[2] || process.env.NONA_REPO;
const label = process.argv[3] || process.env.NONA_LABEL || "nona-agent";
const issues = JSON.parse(execFileSync("gh", ["issue", "list", "-R", repo, "--state", "all", "--label", label, "--limit", "300",
  "--json", "number,title,state,milestone,labels,author"], { encoding: "utf8" }));
const groups = new Map();
for (const i of issues) {
  const v = i.milestone?.title ?? "(no version)";
  if (!groups.has(v)) groups.set(v, []);
  groups.get(v).push(i);
}
const key = (v) => (v.match(/\d+/g) ?? [Infinity]).map(Number);
const order = [...groups.keys()].sort((a, b) => { const x = key(a), y = key(b); for (let k = 0; k < 3; k++) if ((x[k] ?? 0) !== (y[k] ?? 0)) return (x[k] ?? 0) - (y[k] ?? 0); return 0; });
for (const v of order) {
  const list = groups.get(v).sort((a, b) => a.number - b.number);
  const open = list.filter((i) => i.state === "OPEN").length;
  console.log(`\n${v}  (${open} open / ${list.length})`);
  for (const i of list) {
    const st = i.labels.map((l) => l.name).filter((n) => n.startsWith(label + ":") || n === "blocked").map((n) => n.replace(label + ":", "")).join(",");
    console.log(`  ${i.state === "OPEN" ? " " : "✓"} #${i.number} ${i.title.slice(0, 80)}${st ? `  [${st}]` : ""}${i.author?.login ? `  @${i.author.login}` : ""}`);
  }
}
