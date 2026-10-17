// Lead time per released version: from issue opened to the release (tag) of the version that
// contains it — not the merge into main. Unreleased versions are shown as "in progress".
//   node scripts/leadtime.mjs [owner/repo] [--issues]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");
const args = process.argv.slice(2);
const showIssues = args.includes("--issues");
const repo = args.find((a) => !a.startsWith("--")) || process.env.NONA_REPO;
const gh = (...a) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
const json = (...a) => JSON.parse(gh(...a));

const fmt = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
};
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };
const ver = (t) => (t.match(/\d+/g) ?? []).map(Number);
const byVer = (a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0); return 0; };
const tagFor = (title) => { const v = ver(title); return v.length >= 2 ? `v${v[0]}.${v[1]}.${v[2] ?? 0}` : title; };

/** Release time of a tag: the annotated tag's date, else the tagged commit's committer date. */
function tagTime(tag) {
  try {
    const ref = json("api", `repos/${repo}/git/refs/tags/${tag}`);
    if (ref.object.type === "tag") return Date.parse(json("api", `repos/${repo}/git/tags/${ref.object.sha}`).tagger.date);
    return Date.parse(json("api", `repos/${repo}/commits/${ref.object.sha}`).commit.committer.date);
  } catch { return null; }
}

const isRelease = (i) => i.labels.some((l) => /release/i.test(l.name)) || /^\s*release\s+v?\d+\.\d+/i.test(i.title);
const milestones = json("api", "--paginate", `repos/${repo}/milestones?state=all&per_page=100`).sort((a, b) => byVer(a.title, b.title));
const all = [];
for (const ms of milestones) {
  const issues = json("issue", "list", "-R", repo, "--milestone", ms.title, "--state", "all", "--limit", "500",
    "--json", "number,title,state,labels,createdAt").filter((i) => !isRelease(i));
  if (!issues.length) continue;
  const tag = tagFor(ms.title), at = tagTime(tag);
  if (!at) { console.log(`${tag.padEnd(9)} in progress (${issues.filter((i) => i.state === "OPEN").length} open / ${issues.length})`); continue; }
  const lt = issues.map((i) => ({ ...i, ms: at - Date.parse(i.createdAt) })).sort((a, b) => b.ms - a.ms);
  const xs = lt.map((x) => x.ms);
  all.push(...xs);
  console.log(`${tag.padEnd(9)} released ${new Date(at).toISOString().slice(0, 16).replace("T", " ")}  ${String(lt.length).padStart(3)} issue(s)  median ${fmt(median(xs)).padEnd(8)} max ${fmt(xs[0]).padEnd(8)} (#${lt[0].number})  min ${fmt(xs[xs.length - 1])}`);
  if (showIssues) for (const x of lt) console.log(`    #${x.number}  ${fmt(x.ms).padEnd(8)} ${x.title.slice(0, 80)}`);
}
if (all.length) console.log(`\nall released: ${all.length} issue(s), median ${fmt(median(all))}, max ${fmt(Math.max(...all))}`);
