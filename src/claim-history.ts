import { config } from "./config.js";
import { maintenanceAPI as api } from "./github.js";

export const positiveId = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
export type ClaimComment = { id: number; body: string; user: { login: string } };
export type ClaimEvent = { id: number; event: string; label: { name: string }; actor: { login: string }; created_at: string };

/** Both claim protocols read every page and preserve historical terminal comments. */
export async function claimHistory(issue: number, watched: string[], ownId: number | undefined, fail: (message: string) => never) {
  async function list(resource: string): Promise<any[]> {
    const pages = await api("--paginate", "--slurp", `repos/${config.repo}/issues/${issue}/${resource}?per_page=100`);
    if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) fail("unavailable paginated ownership metadata");
    return pages.flat();
  }
  const [comments, all] = await Promise.all([list("comments") as Promise<ClaimComment[]>, list("events")]);
  if (!comments.every(c => positiveId(c?.id) && typeof c.body === "string" && typeof c.user?.login === "string" && c.user.login) ||
      new Set(comments.map(c => c.id)).size !== comments.length) fail("unknown claim comment metadata");
  for (const c of comments) {
    if (c.id === ownId) continue;
    for (const marker of c.body.matchAll(/<!-- nona-(?:maintenance|status)\b/g)) {
      const stateJSON = c.body.slice(marker.index! + marker[0].length).match(/^ (\{[^\n]*?\}) -->/);
      let state: unknown;
      try { state = JSON.parse(stateJSON?.[1] ?? "").state; } catch { fail("unknown foreign claim comment"); }
      if (!["done", "failed", "released"].includes(String(state))) fail("active or unknown foreign claim comment");
    }
  }
  if (!all.every(e => positiveId(e?.id) && typeof e.event === "string")) fail("unknown issue event metadata");
  const events = all.filter(e => ["labeled", "unlabeled"].includes(e.event)).filter(e => {
    if (typeof e.label?.name !== "string") fail("unknown label event metadata");
    return watched.includes(e.label.name);
  }) as ClaimEvent[];
  if (!events.every(e => typeof e.actor?.login === "string" && e.actor.login && Number.isFinite(Date.parse(e.created_at))) ||
      new Set(events.map(e => e.id)).size !== events.length) fail("ambiguous claim event identity");
  return { comments, events: events.sort((a, b) => a.id - b.id) };
}
