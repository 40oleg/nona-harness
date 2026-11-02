import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/maintenance-fixture";
process.env.NONA_PROVIDER = "codex";
process.env.NONA_CLAIM_LABEL = "blocked";
const head = "a".repeat(40), base = "b".repeat(40);
const pr = { number: 1001, url: "https://example.test/pr/1001", headRefName: "nona/issue-1", headRefOid: head,
  isDraft: false, mergeable: "CONFLICTING" as const, mergeStateStatus: "DIRTY", createdAt: "2026-11-01T00:00:00Z", statusCheckRollup: [] };
const historical = [
  { id: 10, body: '✅ old DONE\n<!-- nona-status {"state":"done","note":"original bytes"} -->', user: { login: "old-worker" } },
  { id: 11, body: '❌ old FAILED\n<!-- nona-status {"state":"failed","note":"original bytes"} -->', user: { login: "old-worker" } },
  { id: 12, body: "unrelated owner comment\r\nkeep bytes", user: { login: "owner" } },
];
let issue: any, pull: any, comments: any[], events: any[], requests: string[][], current: string | undefined;
let failure: string, hook: ((args: string[]) => void) | undefined;
let sequence = 100;
const labelsOf = () => issue.labels.map((l: any) => l.name);
const own = () => comments.find(c => c.id > 12)!;
const event = (kind: string, actor = "owner", label = "blocked") => ({ id: sequence++, event: kind,
  label: { name: label }, actor: { login: actor }, created_at: new Date().toISOString() });
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[], _cwd: unknown, timeout: number) => {
    assert.equal(command, "gh");
    assert.equal(timeout, 180_000, "maintenance requests keep the bounded GitHub timeout");
    requests.push(args);
    hook?.(args);
    const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
    const path = args.find(a => a.startsWith("repos/")) ?? args[1];
    if (failure === `${method}:${path}`) throw new Error("fixture transport failure");
    const body = args.find(a => a.startsWith("body="))?.slice(5);
    if (args[0] === "issue") return JSON.stringify(issue);
    if (path === "user") return JSON.stringify({ login: "owner" });
    if (path.endsWith("/pulls/1001")) return JSON.stringify(pull);
    if (path.endsWith("/comments?per_page=100")) return JSON.stringify([comments]);
    if (path.endsWith("/events?per_page=100")) return JSON.stringify([events]);
    if (path.endsWith("/issues/1/comments") && method === "POST") {
      const c = { id: sequence++, body, user: { login: "owner" } }; comments.push(c); return JSON.stringify(c);
    }
    if (path.includes("/issues/comments/")) {
      const c = comments.find(c => c.id === Number(path.split("/").pop()));
      if (method === "PATCH" && failure !== "silent-patch") c.body = body;
      return JSON.stringify(c ?? null);
    }
    if (path.endsWith("/issues/1/labels") && method === "POST") {
      assert.ok(args.includes("labels[]=blocked"));
      assert.equal(args.filter(a => a.startsWith("labels[]=")).length, 1);
      if (!labelsOf().includes("blocked") && failure !== "silent-label") { issue.labels.push({ name: "blocked" }); events.push(event("labeled")); }
      return JSON.stringify(issue.labels);
    }
    if (path.endsWith("/labels/blocked") && method === "DELETE") {
      if (failure !== "silent-unclaim") { issue.labels = issue.labels.filter((l: any) => l.name !== "blocked"); events.push(event("unlabeled")); }
      return JSON.stringify(issue.labels);
    }
    throw new Error(`unexpected request: ${args.join(" ")}`);
  },
} });
const { MaintenanceClaim } = await import("../src/maintenance.js");
const claim = () => new MaintenanceClaim(1, pr, "main", async () => current, async branch => branch === "main" ? pull.base.sha : pull.head.sha);
const mutating = () => requests.filter(r => r.includes("-X"));
beforeEach(() => {
  sequence = 100; requests = []; failure = ""; hook = undefined; current = "v0.1.0";
  comments = structuredClone(historical); events = [];
  issue = { number: 1, title: "fix", body: "", url: "https://example.test/issues/1", state: "OPEN", assignees: [],
    milestone: { number: 5, title: "v0.1.0" }, labels: ["nona-agent", "bug", "nona-agent:done", "nona-agent:failed", "keep"].map(name => ({ name })) };
  pull = { number: 1001, state: "open", draft: false,
    head: { ref: "nona/issue-1", sha: head, repo: { full_name: "40oleg/maintenance-fixture" } },
    base: { ref: "main", sha: base, repo: { full_name: "40oleg/maintenance-fixture" } } };
});

test("new nonce and exact comment own acquisition, heartbeat, terminal delivery and removal without changing history", async () => {
  const c = claim(), before = structuredClone(issue.labels);
  await c.acquire();
  assert.deepEqual(issue.labels, [...before, { name: "blocked" }]);
  const first = own().body;
  const meta = JSON.parse(first.match(/<!-- nona-maintenance (.*?) -->/s)![1]);
  assert.match(meta.nonce, /^[a-f\d-]{36}$/);
  assert.equal(meta.pid, process.pid); assert.ok(meta.host); assert.ok(Date.parse(meta.startedAt));
  await c.heartbeat("agent alive");
  assert.match(own().body, /agent alive/);
  await c.finish("done", "published and verified");
  await c.heartbeat("must not revive");
  await c.assertReleased();
  assert.deepEqual(issue.labels, before);
  assert.deepEqual(comments.slice(0, 3), historical);
  const writes = mutating();
  assert.ok(writes.filter(r => r.includes("PATCH")).every(r => r.includes(`repos/40oleg/maintenance-fixture/issues/comments/${own().id}`)));
  const removeAt = requests.findIndex(r => r.includes("DELETE"));
  const terminalAt = requests.findIndex(r => r.includes("PATCH") && r.some(a => a.includes('"state":"done"')));
  assert.ok(terminalAt >= 0 && terminalAt < removeAt);
  assert.ok(requests.slice(terminalAt + 1, removeAt).some(r => !r.includes("-X") && r.includes(`repos/40oleg/maintenance-fixture/issues/comments/${own().id}`)), "terminal read-back must precede unclaim");
  assert.match(own().body, /"state":"done"/);
});

for (const [name, change] of [
  ["blocked", () => issue.labels.push({ name: "blocked" })],
  ["WIP", () => issue.labels.push({ name: "nona-agent:wip" })],
  ["assignee", () => issue.assignees.push({ login: "foreign" })],
  ["unknown assignees", () => delete issue.assignees],
  ["unknown labels", () => delete issue.labels],
  ["unknown state", () => delete issue.state],
  ["unknown milestone ID", () => delete issue.milestone.number],
  ["inconsistent claim event revision", () => events.push(event("labeled"))],
  ["future version", () => issue.milestone.title = "v0.2.0"],
  ["unknown release", () => current = undefined],
  ["unknown head", () => delete pull.head.sha],
  ["foreign repo", () => pull.head.repo.full_name = "foreign/repo"],
  ["unknown events", () => events.push({ event: "labeled" })],
  ["foreign working comment", () => comments.push({ id: 50, body: '<!-- nona-status {"state":"working"} -->', user: { login: "foreign" } })],
  ["unknown foreign comment", () => comments.push({ id: 50, body: '<!-- nona-status broken -->', user: { login: "foreign" } })],
] as [string, () => void][]) {
  test(`${name} prevents acquisition with no label/comment mutations`, async () => {
    change(); await assert.rejects(claim().acquire(), /maintenance held/); assert.deepEqual(mutating(), []);
  });
}

for (const [name, change] of [
  ["wrong nonce", () => own().body = own().body.replace(/"nonce":"[^"]+"/, '"nonce":"foreign"')],
  ["wrong comment ID", () => own().id++],
  ["foreign comment author", () => own().user.login = "foreign"],
  ["claim removed and re-added by same owner (ABA)", () => events.push(event("unlabeled"), event("labeled"))],
  ["foreign event handoff", () => events.push(event("labeled", "foreign"))],
  ["claim disappeared", () => issue.labels = issue.labels.filter((l: any) => l.name !== "blocked")],
  ["new active foreign comment", () => comments.push({ id: 999, body: '<!-- nona-maintenance {"state":"working"} -->', user: { login: "foreign" } })],
  ["assignee changed", () => issue.assignees = [{ login: "foreign" }]],
  ["release changed", () => current = "v0.2.0"],
  ["issue moved", () => issue.milestone.title = "v0.2.0"],
  ["milestone ID changed", () => issue.milestone.number++],
  ["head changed", () => pull.head.sha = "c".repeat(40)],
  ["base changed", () => pull.base.sha = "c".repeat(40)],
  ["unknown events", () => events = null as any],
] as [string, () => void][]) {
  test(`${name} holds guard, heartbeat and terminal without touching labels/comments`, async () => {
    const c = claim(); await c.acquire(); change(); requests = [];
    const before = structuredClone(comments);
    await assert.rejects(c.assertOwned()); await assert.rejects(c.heartbeat("unsafe")); await assert.rejects(c.finish("done", "unsafe"));
    assert.deepEqual(mutating(), []); assert.deepEqual(comments, before);
  });
}

test("a foreign claim appearing after new comment delivery is never acquired or released", async () => {
  hook = args => {
    if (args.includes("POST") && args.includes("repos/40oleg/maintenance-fixture/issues/1/comments")) {
      issue.labels.push({ name: "blocked" }); events.push(event("labeled", "foreign"));
    }
  };
  await assert.rejects(claim().acquire(), /already claimed|claim changed/);
  assert.ok(labelsOf().includes("blocked"));
  assert.ok(!mutating().some(r => r.some(a => a.includes("/labels"))));
});

for (const target of ["comment", "label", "readback-event", "silent-label"]) {
  test(`claim ${target} failure prevents a clean acquisition`, async () => {
    if (target === "comment") failure = "POST:repos/40oleg/maintenance-fixture/issues/1/comments";
    if (target === "label") failure = "POST:repos/40oleg/maintenance-fixture/issues/1/labels";
    if (target === "silent-label") failure = "silent-label";
    if (target === "readback-event") hook = args => {
      if (args.includes("POST") && args.includes("labels[]=blocked")) events.push(event("labeled", "foreign"));
    };
    await assert.rejects(claim().acquire());
    assert.deepEqual(comments.slice(0, 3), historical);
    assert.ok(!mutating().some(r => r.includes("DELETE")));
  });
}

for (const target of ["patch", "delivery-readback", "unclaim", "unclaim-readback", "silent-patch", "silent-unclaim"]) {
  test(`terminal ${target} failure is not clean and never falls back to generic status`, async () => {
    const c = claim(); await c.acquire(); requests = [];
    if (target === "patch") failure = `PATCH:repos/40oleg/maintenance-fixture/issues/comments/${own().id}`;
    if (target === "delivery-readback") failure = `GET:repos/40oleg/maintenance-fixture/issues/comments/${own().id}`;
    if (target === "unclaim") failure = "DELETE:repos/40oleg/maintenance-fixture/issues/1/labels/blocked";
    if (target.startsWith("silent-")) failure = target;
    if (target === "unclaim-readback") hook = args => {
      if (args.includes("DELETE")) events.push(event("labeled", "foreign"));
    };
    await assert.rejects(c.finish("done", "published"));
    await assert.rejects(c.assertReleased());
    if (target !== "unclaim-readback") assert.ok(labelsOf().includes("blocked"));
    if (["patch", "delivery-readback", "silent-patch"].includes(target)) assert.ok(!requests.some(r => r.includes("DELETE")));
    assert.deepEqual(comments.slice(0, 3), historical);
    assert.ok(!requests.some(r => r.includes("issue") && r.includes("edit")));
  });
}

test("serialized heartbeat cannot patch working status after terminal delivery", async () => {
  const c = claim(); await c.acquire();
  await Promise.all([c.heartbeat("busy"), c.finish("released", "cancelled; work retained"), c.heartbeat("late")]);
  assert.match(own().body, /"state":"released"/);
  assert.deepEqual(comments.slice(0, 3), historical);
});

for (const source of ["ownership-read", "heartbeat-delivery"] as const) {
  test(`${source} uncertainty stays held even after metadata recovers`, async () => {
    const c = claim(); await c.acquire();
    failure = source === "ownership-read"
      ? "GET:repos/40oleg/maintenance-fixture/issues/1/events?per_page=100"
      : `PATCH:repos/40oleg/maintenance-fixture/issues/comments/${own().id}`;
    await assert.rejects(c.heartbeat("running"), /fixture transport failure/);
    failure = ""; requests = [];
    await assert.rejects(c.assertOwned());
    await assert.rejects(c.heartbeat("must not revive"));
    await assert.rejects(c.finish("released", "must not unclaim uncertain work"));
    assert.deepEqual(mutating(), []);
    assert.ok(labelsOf().includes("blocked"));
    assert.deepEqual(comments.slice(0, 3), historical);
  });
}

test("foreign handoff during terminal delivery leaves the foreign blocked label untouched", async () => {
  const c = claim(); await c.acquire(); requests = [];
  hook = args => {
    if (args.includes("PATCH") && args.some(a => a.includes('"state":"done"'))) events.push(event("unlabeled"), event("labeled", "foreign"));
  };
  await assert.rejects(c.finish("done", "published"));
  assert.ok(labelsOf().includes("blocked"));
  assert.ok(!requests.some(r => r.includes("DELETE")));
  assert.deepEqual(comments.slice(0, 3), historical);
});
