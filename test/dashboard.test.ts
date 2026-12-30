import assert from "node:assert/strict";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { Dashboard, type DashboardOptions, type InventoryTask } from "../src/dashboard.js";

const task = (number: number, labels: string[] = [], kind: InventoryTask["kind"] = "issue"): InventoryTask =>
  ({ number, title: "Task " + number, kind, labels, assignees: [], milestone: "v0.39.0" });
const now = Date.now();

test("worker panel groups holds by reason and kind without claiming stale or active work", () => {
  const page = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const fn = page.match(/function queueReasons\(snapshot\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(fn);
  const reasons = runInNewContext("(" + fn + ")") as (data: object) => unknown;
  const hold = { kind: "issue", state: "blocked", reason: "Review" };
  const snapshot = { inventoryAt: now, phase: "running", tasks: [
    { ...hold, number: 1, kind: "pr" }, { ...hold, number: 2 },
    { ...hold, number: 3, state: "waiting" }, { ...hold, number: 4, state: "running" },
    { ...hold, number: 5, kind: "pr", staleChecks: {} }, { ...hold, number: 6, state: "queued" },
  ] };
  assert.deepEqual(JSON.parse(JSON.stringify(reasons(snapshot))), [
    ["Issues · Review", [2, 3]], ["PRs · Review", [1]], ["PRs · Awaiting a fresh scan", [5]],
  ]);
  const expired = { ...hold, kind: "pr", staleChecks: { failed: 2 }, reason: "Old failure" };
  const tasks = ["unknown", "running", "queued"].map((state, number) => ({ ...expired, state, number: number + 7 }));
  assert.deepEqual(JSON.parse(JSON.stringify(reasons({ ...snapshot, tasks }))), [["PRs · Awaiting a fresh scan", [7]]]);
  for (const status of [{ inventoryStale: true }, { inventoryAt: null }, { inventoryError: "offline" },
    { pollError: "offline" }, { maintenanceError: "offline" }, { phase: "paused" }])
    assert.equal(JSON.stringify(reasons({ ...snapshot, ...status })), "[]");
});

test("free slots show the queue and the most common open dependencies in the current release", () => {
  const page = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const fn = page.match(/function slotSummary\(snapshot\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(fn);
  const summary = runInNewContext("(" + fn + ")") as (snapshot: object) => string;
  const wait = { kind: "issue", state: "waiting", milestone: "v0.40.0" };
  const pr = { ...wait, kind: "pr", checks: { pending: 25 } };
  const data = {
    inventoryAt: now, pollAt: now, phase: "running", running: 6, maxParallel: 20,
    currentVersion: wait.milestone, tasks: [
      { ...wait, dependencies: [820, 864, 864] }, { ...wait, dependencies: [820] },
      { ...wait, state: "blocked", dependencies: [784] }, { ...wait, state: "running", dependencies: [864] },
      { ...wait, milestone: "v0.41.0", dependencies: [900] }, { ...wait, state: "unknown" },
      pr, { ...pr, checks: null, staleChecks: { pending: 5 } }, { ...pr, milestone: "v0.41.0" },
    ],
  };
  assert.equal(summary(data), "14 free slots · No tasks queued · v0.40.0 · 3 issues with open dependencies · 1 PR with pending CI\n" +
    "Most common dependencies · #820 (2 issues) · #784 (1 issue) · #864 (1 issue)");
  assert.equal(summary({ ...data, running: 19, tasks: [{ ...wait, state: "queued", milestone: "v0.41.0" }] }),
    "1 free slot · 1 task queued");
  assert.equal(summary({ ...data, currentVersion: null }), "14 free slots · No tasks queued");
  assert.equal(summary({ ...data, currentVersion: null, activeSlots: 8 }), "12 free slots · No tasks queued");
  assert.equal(summary({ ...data, activeSlots: 20 }), "");
  for (const flags of [{ running: 20 }, { running: 21 }, { pollAt: null }, { phase: "paused" },
    { inventoryAt: null }, { inventoryStale: true }, { inventoryError: true }, { pollError: true }, { maintenanceError: true }])
    assert.equal(summary({ ...data, ...flags }), "");
});

test("worker slot waits and pending PRs are distinct even for drafts and expired scans", () => {
  const page = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const fn = page.match(/function pollSummary\(snapshot\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(fn);
  const summary = runInNewContext("(" + fn + ")") as (data: object) => string;
  const data = {
    inventoryAt: now, lastPoll: "version=v0.40.0 started=2 waiting=0 held=1",
    tasks: [
      { kind: "issue", checks: { pending: 1 } },
      { kind: "pr", checks: { pending: 38, draft: true } },
      { kind: "pr", checks: { pending: 0 } },
      { kind: "pr", checks: null, staleChecks: { pending: 5 } },
    ],
  };
  assert.equal(summary(data), "v0.40.0 · Issue starts 2 · Waiting for a worker slot 0 · Setup holds 1 · PRs with pending CI 1 · PR status unknown 1");
  for (const flags of [{ inventoryStale: true }, { inventoryAt: null }, { maintenanceError: true }])
    assert.match(summary({ ...data, ...flags }), /PR checks unavailable$/);
});

const options = (): DashboardOptions => ({
  repo: "owner/repo", label: "queue", claimLabel: "blocked", pollIntervalSec: 60,
  inventory: async () => [task(1, ["queue"]), task(2, [], "pr")],
  runtime: () => ({
    mode: "codex", phase: "running", maxParallel: 1, running: [], workers: [],
    done: 0, failed: 0, pausedUntil: 0, nextPollAt: 0, lastPoll: "",
  }),
});

test("unconfirmed claims are separate from live workers and hidden when inventory expires", () => {
  const page = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const source = page.match(/function otherClaims\(snapshot\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(source);
  const claims = runInNewContext("(" + source + ")");
  const row = { ...task(1), state: "blocked", reason: "Existing worker claim; ownership must be verified" };
  const data = { inventoryAt: now, tasks: [row, { ...row, number: 2, state: "running" }, { ...row, number: 3, kind: "pr" }] };
  assert.equal(claims(data), "Claims without confirmed local activity (1) · #1");
  assert.equal(claims({ ...data, inventoryStale: true }), "");
});

test("standalone activity counts once, only on claimed issues, and never changes controller state", async () => {
  const runtime = options().runtime();
  runtime.running = [1];
  const entry = { issue: 2, phase: "review", model: "Codex", startedAt: now, phaseStartedAt: now,
    lastEventAt: now, lastEvent: "command_execution", costUsd: 0 };
  const rows = [task(1, ["blocked"]), task(2, ["blocked"]), task(3), task(4, ["blocked"], "pr"), task(5, ["blocked"])];
  let live = true;
  const dashboard = new Dashboard({ ...options(), inventory: async () => rows, runtime: () => runtime,
    standalone: () => live ? [1, 2, 2, 3, 4, 9].map(issue => ({ ...entry, issue })) : [] });
  await dashboard.refresh();
  const snap = dashboard.snapshot();
  assert.equal(snap.running, 2);
  assert.equal(snap.controllerRunning, 1);
  assert.deepEqual(snap.workers.map(w => w.issue), [1, 2]);
  assert.equal(snap.workers[1].standalone, true);
  assert.equal(snap.tasks[1].state, "running");
  assert.equal(snap.tasks[4].state, "blocked");
  assert.deepEqual(runtime.running, [1]);
  assert.deepEqual(runtime.workers, []);
  live = false;
  assert.equal(dashboard.snapshot().tasks[1].state, "blocked");
  assert.equal(dashboard.snapshot().running, 1);
});

test("live standalone PR work uses a display slot without taking a claim or changing CI", async () => {
  const runtime = options().runtime();
  runtime.running = [1];
  const entry = { issue: 815, phase: "review", model: "Codex", startedAt: now, phaseStartedAt: now,
    lastEventAt: now, lastEvent: "command_execution", costUsd: 0 };
  let live = true;
  const dashboard = new Dashboard({ ...options(), runtime: () => runtime,
    inventory: async () => [task(1, ["blocked"]), task(777), task(815, [], "pr"), task(802, [], "pr")],
    standalone: () => live ? [entry, { ...entry, lastEventAt: now - 1, phase: "fix" },
      { ...entry, issue: 802, phase: "fix", lastEvent: "secret command" },
      { ...entry, issue: 777 }, { ...entry, issue: 999 }, { ...entry, issue: 1 }] : [] });
  await dashboard.refresh();
  const snap = dashboard.snapshot();
  assert.equal(snap.activeSlots, 3);
  assert.equal(snap.running, 1);
  assert.deepEqual(snap.workers.map(w => w.issue), [1]);
  assert.deepEqual(snap.prWorkers.map(w => [w.issue, w.kind, w.phase, w.title, w.activityKind]),
    [[815, "pr", "review", "Task 815", "Command"], [802, "pr", "fix", "Task 802", "—"]]);
  assert.equal(JSON.stringify(snap).includes("secret command"), false);
  assert.deepEqual(runtime.running, [1]);
  const page = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const render = page.match(/function renderWorkers\(\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(render);
  const links: string[] = [];
  const element = () => ({ append() {}, replaceChildren() {} });
  const view = runInNewContext("(" + render + ")", {
    data: snap, $: element, text: element, document: { createElement: element }, slotAssignments: new Map(),
    queueReasons: () => [], slotSummary: () => "", otherClaims: () => "", appendTaskRefs() {}, age: () => "",
    taskLink(number: number, kind: string) { links.push(kind + "/" + number); return element(); },
  });
  view();
  assert.deepEqual(links, ["issue/1", "pr/815", "pr/802"]);
  live = false;
  const finished = dashboard.snapshot();
  assert.equal(finished.activeSlots, 1);
  assert.deepEqual(finished.prWorkers, []);
  assert.deepEqual(finished.tasks.map(t => [t.state, t.reason]), snap.tasks.map(t => [t.state, t.reason]));
});

test("queue and table links distinguish issue and PR numbers, leaving unknown references as text", () => {
  const page = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const fn = page.match(/function appendTaskRefs\(container, message, inventory\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(fn);
  const render = runInNewContext("(" + fn + ")", {
    taskLink: (n: number, kind: string, text: string) => "[" + kind + n + " " + text + "]",
  });
  const parts: string[] = [];
  const inventory = new Map([[887, task(887)], [815, task(815, [], "pr")]]);
  render({ append: (s: string) => parts.push(s) }, "Open dependencies · #887, #815. #999 <test>", inventory);
  assert.equal(parts.join(""), "Open dependencies · [issue887 #887], [pr815 #815]. #999 <test>");
});

test("unlabelled tasks show open prerequisites from the same inventory without changing claims or eligibility", async () => {
  const rows = [
    { ...task(829), dependencies: [820, 782, 888, 829, 820] },
    { ...task(830, ["blocked"]), dependencies: [820] },
    { ...task(831, ["queue"]), dependencies: [820] },
    task(820), task(782, [], "pr"),
  ];
  const dashboard = new Dashboard({ ...options(), inventory: async () => rows });
  await dashboard.refresh();
  const [waiting, claimed, queued] = dashboard.snapshot().tasks;
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.reason, "Open dependencies · #820, #782");
  assert.deepEqual(waiting.dependencies, [820, 782]);
  assert.equal(claimed.state, "blocked");
  assert.match(claimed.reason, /worker claim/);
  assert.equal(queued.state, "unknown");
  rows.splice(3);
  await dashboard.refresh();
  assert.equal(dashboard.snapshot().tasks[0].reason, "Outside the harness queue");
  assert.doesNotMatch(JSON.stringify(dashboard.snapshot()), /#820/);
});

test("invalid GitHub inventory retains the last valid rows without exposing extra fields", async () => {
  let rows = [{ ...task(1), body: "private issue body" }];
  const dashboard = new Dashboard({ ...options(), inventory: async () => rows });
  await dashboard.refresh();
  assert.doesNotMatch(JSON.stringify(dashboard.snapshot()), /private issue body/);
  rows = [rows[0], rows[0]];
  await dashboard.refresh();
  assert.equal(dashboard.snapshot().inventoryStale, true);
  assert.equal(dashboard.snapshot().tasks.length, 1);
});

test("fresh inventory cannot renew an expired decision or its CI credit", async t => {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const dashboard = new Dashboard(options());
  dashboard.current("v0.39.0", undefined, {
    number: 34, version: "v0.39.0", closed: false, members: [
      { number: 1, title: "Open", labels: [], release: false, state: "OPEN" },
    ],
  });
  dashboard.observe("issue", 1, "queued", "Waiting for worker");
  dashboard.observe("pr", 2, "ready", "Green", {
    issue: 1, total: 2, passed: 2, pending: 0, failed: 0, failedNames: [], verified: true,
  });
  await dashboard.refresh();
  assert.equal(dashboard.snapshot().readiness?.issues[0].validation, 1);
  time += 181_000;
  await dashboard.refresh();
  const snapshot = dashboard.snapshot();
  assert.equal(snapshot.inventoryStale, false);
  assert.deepEqual(snapshot.tasks.map(row => row.state), ["unknown", "unknown"]);
  assert.equal(snapshot.tasks[1].checks, null);
  assert.equal(snapshot.tasks[1].staleChecks?.observedAt, now);
  assert.equal(snapshot.tasks[1].staleChecks?.passed, 2);
  assert.match(snapshot.tasks[1].reason, /stale/);
  assert.equal(snapshot.readiness?.issues[0].validation, 0);
});

test("a pause preserves historical CI without reviving a queued PR or linking an old worker", async t => {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const settings = options();
  const runtime = settings.runtime();
  const dashboard = new Dashboard({ ...settings, runtime: () => runtime,
    inventory: async () => [task(1), task(2, [], "pr"), task(3, [], "pr")],
  });
  const counts = { total: 5, passed: 2, pending: 2, failed: 1, failedNames: ["Windows"] };
  dashboard.observe("pr", 2, "queued", "Retry scheduled", { ...counts, issue: 1, draft: true });
  await dashboard.refresh();
  assert.equal(dashboard.snapshot().tasks[1].state, "queued");

  runtime.phase = "paused";
  runtime.pausedUntil = now + 300_000;
  runtime.running = [1];
  time += 181_000;
  await dashboard.refresh();
  const [issue, expired, unseen] = dashboard.snapshot().tasks;
  assert.equal(issue.state, "running");
  assert.equal(expired.state, "unknown");
  assert.match(expired.reason, /paused/);
  assert.equal(expired.observedAt, now);
  assert.equal(expired.checks, null);
  assert.deepEqual(expired.staleChecks, { observedAt: now, ...counts });
  assert.equal(unseen.staleChecks, null);
  assert.doesNotMatch(unseen.reason, /stale/);

  runtime.phase = "running";
  runtime.running = [];
  time = runtime.pausedUntil;
  await dashboard.refresh();
  const resumed = dashboard.snapshot().tasks[1];
  assert.equal(resumed.state, "unknown");
  assert.doesNotMatch(resumed.reason, /paused/);
  assert.equal(resumed.staleChecks?.observedAt, now);
  dashboard.observe("pr", 2, "waiting", "New checks", { ...counts, failed: 0, pending: 3, failedNames: [] });
  const fresh = dashboard.snapshot().tasks[1];
  assert.equal(fresh.state, "waiting");
  assert.equal(fresh.observedAt, time);
  assert.equal(fresh.checks?.failed, 0);
  assert.equal(fresh.staleChecks, null);
});

test("foreign browsers are denied and a snapshot exception cannot terminate the controller", async () => {
  const settings = options();
  let fail = true;
  const dashboard = new Dashboard({ ...settings, runtime: () => {
    if (fail) throw new Error("private diagnostics");
    return settings.runtime();
  } });
  const url = await dashboard.start(0);
  try {
    const api = url + "/api/status";
    assert.equal((await fetch(api, { headers: { Origin: "https://foreign.example" } })).status, 403);
    const unavailable = await fetch(api);
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /private/);
    fail = false;
    const ok = await fetch(api, { headers: { Origin: url } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(ok.headers.get("referrer-policy"), "no-referrer");
  } finally {
    await dashboard.close();
  }
});

test("dashboard reports actual worker slots, decisions and CI; failed reads retain stale inventory", async () => {
  const tasks = [task(1), task(2, ["blocked"]), task(3, ["nona-agent"]), task(4, [], "pr"),
    { ...task(5, ["nona-agent"]), milestone: "v0.40.0" }];
  let offline = false;
  let reads = 0;
  let running = [1];
  const dashboard = new Dashboard({
    repo: "nona-friends/nona", label: "nona-agent", claimLabel: "blocked", pollIntervalSec: 60,
    inventory: async () => {
      reads++;
      if (offline) throw new Error("private auth diagnostic");
      return tasks;
    },
    runtime: () => ({
      mode: "codex", phase: "running", maxParallel: 3, running,
      modelRouting: [{ difficulty: "Complex", requested: "gpt-6.3-astra", effective: "gpt-6-astra" }],
      workers: [{ issue: 1, phase: "review", model: "opus", startedAt: now, phaseStartedAt: now,
        lastEventAt: now, lastEvent: "private agent command", costUsd: 0 }],
      done: 1, failed: 0, pausedUntil: 0, nextPollAt: now + 60_000, lastPoll: "1 free issue(s)",
    }),
  });
  dashboard.current("v0.39.0", "Release pending");
  dashboard.observe("issue", 3, "queued", "Eligible; awaiting a worker slot");
  dashboard.observe("pr", 4, "waiting", "Hosted CI is queued or running",
    { issue: 3, total: 5, passed: 2, pending: 2, failed: 1, failedNames: ["Windows checks"] });
  const url = await dashboard.start(0);
  try {
    await Promise.all([dashboard.refresh(), dashboard.refresh()]);
    assert.equal(reads, 1);
    const response = await fetch(url + "/api/status");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const raw = await response.text();
    assert.doesNotMatch(raw, /private agent command/);
    const snapshot = JSON.parse(raw);
    assert.equal(snapshot.running, 1);
    assert.equal(snapshot.maxParallel, 3);
    assert.equal(snapshot.workers[0].phase, "review");
    assert.equal(snapshot.workers[0].milestone, "v0.39.0");
    assert.equal(snapshot.workers[0].activityKind, "—");
    assert.deepEqual(snapshot.modelRouting, [{ difficulty: "Complex", requested: "gpt-6.3-astra", effective: "gpt-6-astra" }]);
    assert.equal(snapshot.releaseReason, "Release pending");
    assert.deepEqual(snapshot.tasks.map((t: any) => t.state), ["running", "blocked", "queued", "waiting", "waiting"]);
    assert.equal(snapshot.tasks[3].checks.failedNames[0], "Windows checks");
    assert.match(snapshot.tasks[4].reason, /v0\.39\.0/);
    const html = await (await fetch(url)).text();
    assert.match(html, /Local workers/);
    assert.ok(html.indexOf('id="workers"') < html.indexOf('id="readinessPercent"'));
    assert.match(html, /Available models in the ChatGPT app/);
    assert.match(html, /Stale CI/);
    assert.equal((await fetch(url + "/api/status", { method: "POST" })).status, 405);
    const forbidden = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url + "/api/status", { headers: { Host: "foreign.example" } }, res => {
        res.resume(); resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(forbidden, 403);
    assert.equal(reads, 1, "HTTP requests must not query GitHub");
    offline = true;
    running = [];
    await dashboard.refresh();
    const stale = dashboard.snapshot();
    assert.equal(stale.running, 0);
    assert.equal(stale.inventoryStale, true);
    assert.equal(stale.inventoryAt, snapshot.inventoryAt);
    assert.equal(stale.tasks.length, 5);
    assert.doesNotMatch(JSON.stringify(stale), /private auth diagnostic/);
  } finally {
    await dashboard.close();
  }
  await assert.rejects(fetch(url + "/api/status"));
});

test("each advance milestone has independent weighted readiness and stale scope evidence", async () => {
  const current = { number: 34, version: "v0.39.0", closed: false, members: [
    { number: 1, title: "Current implementation", state: "CLOSED" as const, labels: [], release: false },
  ] };
  const next = { number: 35, version: "v0.40.0", closed: false, members: [
    { number: 2, title: "Future implementation", state: "OPEN" as const, labels: ["complex"], release: false },
    { number: 3, title: "Cancelled", state: "CLOSED" as const, stateReason: "not_planned", labels: [], release: false },
  ] };
  const later = { number: 36, version: "v0.41.0", closed: false, members: [
    { number: 4, title: "Closed task", state: "CLOSED" as const, labels: [], release: false },
    { number: 5, title: "Open task", state: "OPEN" as const, labels: [], release: false },
  ] };
  let missing = false;
  let reads = 0;
  const dashboard = new Dashboard({
    repo: "nona-friends/nona", label: "nona-agent", claimLabel: "blocked", pollIntervalSec: 60,
    inventory: async () => [task(1), { ...task(2), milestone: next.version }, { ...task(5), milestone: later.version },
      { ...task(10, [], "pr"), milestone: later.version }],
    runtime: () => ({
      mode: "codex", phase: "running", maxParallel: 3, running: [2],
      workers: [{ issue: 2, phase: "impl 2/3", model: "opus", startedAt: now, phaseStartedAt: now,
        lastEventAt: now, lastEvent: "", costUsd: 0 }],
      done: 0, failed: 0, pausedUntil: 0, nextPollAt: now + 60_000, lastPoll: "Advance",
    }),
    advanceScopes: async versions => {
      reads++;
      return [next, later].filter(scope => versions.includes(scope.version) && (!missing || scope.version === later.version));
    },
  });
  dashboard.current(current.version, "Current release", current);
  dashboard.workAhead([next.version, later.version]);
  dashboard.observe("pr", 10, "waiting", "Future merge held", { issue: 5, total: 10, passed: 7, pending: 3, failed: 0, failedNames: [] });
  await Promise.all([dashboard.refresh(), dashboard.refresh()]);
  const snapshot = dashboard.snapshot();
  assert.equal(reads, 1, "coalesced scope refresh");
  assert.deepEqual(snapshot.releases.map(r => r.version), [current.version, next.version, later.version]);
  assert.equal(snapshot.releases[0].readiness?.percent, 80);
  assert.equal(snapshot.releases[1].workerCount, 1);
  assert.equal(snapshot.releases[1].readiness?.excluded, 1);
  assert.ok((snapshot.releases[1].readiness?.percent ?? 0) > 0);
  assert.equal(snapshot.releases[1].readiness?.benchmarkRun, null);
  assert.equal(snapshot.releases[2].readiness?.issues.find(issue => issue.number === 5)?.validation, 0.7);
  assert.ok(snapshot.releases[2].readiness!.percent < 80);
  missing = true;
  await dashboard.refresh();
  const stale = dashboard.snapshot().releases;
  assert.equal(stale[1].scopeError, true);
  assert.equal(stale[1].scopeStale, true);
  assert.equal(stale[1].readiness?.percent, snapshot.releases[1].readiness?.percent);
  assert.equal(stale[2].scopeError, false);
  dashboard.workAhead([later.version]);
  await dashboard.refresh();
  assert.deepEqual(dashboard.snapshot().releases.map(r => r.version), [current.version, later.version]);
});
