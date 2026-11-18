/** In-memory REST transport used by controller tests. Every label change creates a timeline revision. */
export interface OrdinaryFixture {
  issue: { number: number; state: string; labels: { name: string }[] };
  comments: { id: number; body: string; user: { login: string } }[];
  events: { id: number; event: string; label: { name: string }; actor: { login: string }; created_at: string }[];
  actor?: string;
  labelWrite?: () => void;
}

export function ordinaryResponse(args: string[], f: OrdinaryFixture): string | undefined {
  if (args[0] !== "api") return;
  const path = args.find(a => a.startsWith("repos/")) ?? args[1];
  if (path === "user") return args.includes("--jq") || args.includes("-q") ? "owner" : JSON.stringify({ login: f.actor ?? "owner" });
  if (args.includes("--slurp")) {
    if (path.includes("/comments?")) return JSON.stringify([f.comments]);
    if (path.includes("/events?")) return JSON.stringify([f.events]);
  }
  const method = args[args.indexOf("-X") + 1];
  const body = args.find(a => a.startsWith("body="))?.slice(5);
  if (path.endsWith("/comments") && method === "POST") {
    const c = { id: Math.max(0, ...f.comments.map(c => c.id)) + 1, body: body!, user: { login: f.actor ?? "owner" } };
    f.comments.push(c);
    return JSON.stringify(c);
  }
  if (path.includes("/issues/comments/")) {
    const c = f.comments.find(c => c.id === Number(path.split("/").pop()));
    if (method === "PATCH" && c) c.body = body!;
    return JSON.stringify(c ?? null);
  }
  if (path.endsWith("/labels") && method === "POST" || path.includes("/labels/") && method === "DELETE") {
    const adding = method === "POST";
    const names = adding ? args.filter(s => s.startsWith("labels[]=")).map(s => s.slice(9)) : [decodeURIComponent(path.split("/").at(-1)!)];
    for (const name of names) {
      if (adding === f.issue.labels.some(l => l.name === name)) continue;
      if (adding) f.issue.labels.push({ name });
      else f.issue.labels = f.issue.labels.filter(l => l.name !== name);
      f.events.push({ id: f.events.length + 1, event: adding ? "labeled" : "unlabeled",
        label: { name }, actor: { login: f.actor ?? "owner" }, created_at: new Date().toISOString() });
    }
    f.labelWrite?.();
    return JSON.stringify(f.issue.labels);
  }
  if (path.endsWith("/issues/" + f.issue.number)) {
    if (method === "PATCH" && args.includes("state=closed")) f.issue.state = "CLOSED";
    return JSON.stringify({ ...f.issue, state: f.issue.state.toLowerCase(), state_reason: "completed", closed_at: "2026-11-17T02:02:00Z" });
  }
}
