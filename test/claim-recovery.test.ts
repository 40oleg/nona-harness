import { advanceCapacity, metrics, releaseMemo } from "../src/throughput.js";
import assert from "node:assert/strict";
import { AgentCleanupError } from "../src/agent-process.js";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { ordinaryResponse, type OrdinaryFixture } from "./ordinary-api.fixture.js";

// Read, erase types and evaluate real function bodies in a closed VM. Never import
// main/config/provider/SDK, install process handlers, or launch a real controller.
function source(name: string): string {
  return stripTypeScriptTypes(readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8")
    .replace(/^import .*;\r?$/gm, ""), { mode: "strip" });
}
const mainSource = source("main").split("// Anything that escapes the normal flow")[0];
const githubSource = ["read-retry", "github"].map(n => source(n).replace(/^export /gm, "")).join("\n");
const claimSource = ["claim-history", "ordinary"].map(n => source(n).replace(/^export /gm, "")).join("\n");
const now = Date.parse("2026-11-03T20:14:00Z");
const fresh = "2026-11-03T20:13:00Z";
const old = "2000-01-01T00:00:00Z";

function fixture(body?: string, owned = false, outcome = "success") {
  const issue = { number: 73, title: "fixture", body: "", url: "https://example.test/issues/73",
    author: { login: "owner" }, state: "OPEN", assignees: [],
    milestone: { number: 1, title: "v0.1.0" },
    labels: ["nona-agent", "bug", "keep", ...(owned ? [] : ["nona-agent:wip", "blocked"])].map(name => ({ name })) };
  const comments = [{ id: 1, body: "unrelated comment\r\nkeep bytes", user: { login: "owner" } },
    ...(body === undefined ? [] : [{ id: 2, body, user: { login: "old-worker" } }])];
  const events: OrdinaryFixture["events"] = [];
  const writes: string[][] = [], messages: string[] = [], probes: number[] = [];
  let pipelineRuns = 0, removed = 0, queueScans = 0, wipScans = 0, preparations = 0;
  let head = "a".repeat(40);
  let api: any;
  const config = { repo: "fixture/private", label: "nona-agent", claimLabel: "blocked",
    provider: "codex", auth: "auto", maxParallel: 1, staleMin: 75, networkPauseMin: 5, rateLimitPauseMin: 30,
    autoRelease: false, ghHeartbeatMin: 30, priority: "normal", preventSleep: false };
  const labels = { wip: "nona-agent:wip", done: "nona-agent:done", failed: "nona-agent:failed" };
  const sh = async (command: string, args: string[]) => {
    assert.equal(command, "gh");
    const path = args.find(a => a.startsWith("repos/")) ?? "";
    if (args.includes("-X")) writes.push([...args]);
    const rest = ordinaryResponse(args, { issue, comments, events });
    if (rest !== undefined) return rest;
    if (args[0] === "api" && path.includes("comments?")) {
      return comments.filter(c => c.body.includes("<!-- nona-status")).map(c => JSON.stringify(c)).join("\n");
    }
    if (args[0] === "issue" && args[1] === "list") {
      if (args.includes("--search")) { queueScans++; return JSON.stringify(owned && !pipelineRuns ? [issue] : []); }
      wipScans++;
      return JSON.stringify(issue.labels.some(l => l.name === labels.wip) ? [issue] : []);
    }
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify(issue);
    if (args[0] === "issue" && args[1] === "edit") {
      writes.push([...args]);
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--remove-label") { const name = args[++i]; issue.labels = issue.labels.filter(l => l.name !== name); }
        else if (args[i] === "--add-label") issue.labels.push({ name: args[++i] });
      }
      return "";
    }
    if (args[0] === "issue" && ["close", "comment"].includes(args[1])) {
      writes.push([...args]); if (args[1] === "close") issue.state = "CLOSED";
      return "";
    }
    throw new Error(`unexpected gh boundary: ${args.join(" ")}`);
  };
  const activity = new Map<number, any>();
  class FixedDate extends Date {
    constructor(value: string | number = now) { super(value); }
    static now() { return now; }
  }
  const context = {
    Date: FixedDate, AbortController, isNona: false, advanceCapacity, metrics, releaseMemo, config, labels, sh, hostname: () => "this-host",
    pause: async () => {},
    process: { pid: 7300, argv: ["--once"], env: {}, platform: "fixture",
      kill: (pid: number) => { probes.push(pid); throw Object.assign(new Error("dead"), { code: "ESRCH" }); },
      once: () => { throw new Error("real signal handlers forbidden in this fixture"); } },
    activity, MODEL: {}, NETWORK_TEXT: /network error/,
    logDir: "fixture", fmtDuration: () => "old", log: (_level: string, _scope: string, text: string) => messages.push(text),
    forIssue: () => ({ info: (s: string) => messages.push(s), warn: (s: string) => messages.push(s), error: (s: string) => messages.push(s) }),
    setPhase: (n: number, phase: string) => activity.set(n, { issue: n, phase, startedAt: now, lastEventAt: now, costUsd: 0 }),
    currentVersion: async () => "v0.1.0", maintainPRs: async () => [],
    workAheadVersions: async () => [], isReleaseIssue: () => false,
    tendCurrentVersion: async () => {}, ensureMilestone: async () => {}, releaseGate: async () => true,
    unclaimedMaintenanceIssue: (i: typeof issue) => !i.labels.some(l => [labels.wip, "blocked"].includes(l.name)),
    createWorkspace: async () => {
      if (++preparations === 1 && outcome === "network-before-claim") throw Error("network error");
      return { dir: "fixture", branch: "fixture" };
    },
    removeWorkspace: async (_ws: unknown, _head: string, guard: () => Promise<void>) => { if (guard) await guard(); removed++; },
    commitsAhead: async () => ["ci-refresh", "post-publication-drift"].includes(outcome) ? 1 : 0, workspaceHead: async () => head,
    workspaceClean: async () => outcome !== "dirty", diffStat: async () => "fixture diff",
    publishPR: async () => { const published = "c".repeat(40); head = outcome === "post-publication-drift" ? "d".repeat(40) : published;
      return { url: "fixture/pr/1", head: published }; },
    baseHead: async () => outcome === "base-changed" ? "b".repeat(40) : head,
    StopError: class extends Error {}, AgentCleanupError,
    runPipeline: async () => {
      pipelineRuns++;
      // Exercise the actual recovery entrypoint and heartbeat while this job is
      // locally running: neither may release it; its own heartbeat still works.
      await api.recoverStale("v0.1.0");
      await api.githubHeartbeat();
      if (outcome === "shutdown") { api.shutdown.abort(); throw new Error("fixture stopped"); }
      if (outcome === "failure") throw new Error("fixture pipeline failed");
      if (outcome === "unverified-agent-exit") throw new AgentCleanupError("tree PID 7311 unverified");
      if (outcome === "handoff") {
        for (const kind of ["unlabeled", "labeled"]) events.push({ id: events.length + 1,
          actor: { login: "owner" }, event: kind, label: { name: "blocked" }, created_at: new Date().toISOString() });
      }
      return { noChangesNeeded: true, reviewedHead: outcome === "post-review-drift" ? "b".repeat(40) : head,
        draft: outcome === "draft", body: "verified fixture" };
    },
  };
  const gh: any = runInNewContext(`(() => { ${githubSource}; return {
    listWip, readStatus, getIssue, maintenanceAPI, listFreeIssues
  }; })()`, context);
  gh.isAuthorized = async () => ({ ok: true });
  const OrdinaryClaim = runInNewContext(`(() => { ${claimSource}; return OrdinaryClaim; })()`, {
    ...context, getIssue: gh.getIssue, api: gh.maintenanceAPI, randomUUID: () => "796ff73e-c2c4-4639-baf6-c271438f243b",
  });
  api = runInNewContext(`(() => { ${mainSource}; return {
    recoverStale, tick, handle, githubHeartbeat, main, running, setupHolds, shutdown, onNetwork,
    onGitHubLimit, dispatchAfter, onRateLimit,
    resume: () => { pausedUntil = 0; githubUntil = 0; }
  }; })()`, { ...context, gh, OrdinaryClaim, assertNoOperatorHold: () => {} });
  return { api, issue, comments, writes, messages, probes, gh,
    counts: () => ({ pipelineRuns, removed, queueScans, wipScans }) };
}
const status = (data: object) => `<!-- nona-status ${JSON.stringify(data)} -->`;

test("ordinary PR completion verifies the final CI refresh commit before pruning the worktree", async () => {
  const f = fixture(undefined, true, "ci-refresh");
  await f.api.tick("main"); await Promise.all(f.api.running.values());
  assert.equal(f.counts().pipelineRuns, 1);
  assert.equal(f.counts().removed, 1);
  assert.deepEqual(f.issue.labels.map(l => l.name), ["nona-agent", "bug", "keep", "nona-agent:done"]);
  assert.equal(f.issue.state, "OPEN");
});

// Reintroducing gh.release (or any status/label write) in recovery must fail
// these tests, even when worker metadata appears stale or locally recognizable.
const cases: [string, string | undefined][] = [
  ["missing status", undefined],
  ["malformed status", '<!-- nona-status {"state":broken} -->'],
  ["old working status", status({ state: "working", ts: old, host: "foreign", pid: 17 })],
  ["fresh foreign worker", status({ state: "working", ts: fresh, host: "foreign", pid: 17 })],
  ["same-host dead PID", status({ state: "working", ts: fresh, host: "this-host", pid: 17 })],
  ["same-host current PID", status({ state: "working", ts: fresh, host: "this-host", pid: 7300 })],
  ["missing timestamp", status({ state: "working", host: "foreign", pid: 17 })],
  ["malformed timestamp", status({ state: "working", ts: "invalid", host: "this-host", pid: 17 })],
  ["inconsistent worker metadata", status({ state: "working", ts: old, host: 123, pid: "7300" })],
  ["terminal status with WIP labels", status({ state: "released", ts: old, host: "this-host", pid: 7300 })],
];
for (const [name, body] of cases) {
  test(`actual recovery poll observes ${name} without taking ownership`, async () => {
    const f = fixture(body);
    const before = JSON.stringify([f.issue, f.comments]);
    await f.api.tick("main");
    await f.api.tick("main");
    assert.deepEqual(f.writes, [], "pre-existing claim must never be released or have labels/status rewritten");
    assert.equal(JSON.stringify([f.issue, f.comments]), before);
    assert.equal(f.counts().pipelineRuns, 0, "pre-existing worker must not be taken over");
    assert.deepEqual(f.probes, [], "PID liveness is not ownership evidence");
    assert.equal(f.counts().wipScans, 2, "exercise real repeated poll recovery");
    assert.ok(f.messages.some(s => /operator.*ownership verification/i.test(s)), "explain the explicit operator requirement");
  });
}

test("startup reports observation and completes its first recovery scan without mutation", async () => {
  const f = fixture();
  // All startup effects are fake: no real handlers, intervals, clone or GH call.
  // Reuse the exact startup body in a fresh closed VM with its entrypoint exposed.
  const startup = mainSource.slice(mainSource.indexOf("async function main()"));
  const run = runInNewContext(`(() => { ${startup}; return main; })()`, {
    config: { ghHeartbeatMin: 30, maxParallel: 1 }, process: { env: {}, once: () => {} },
    assertNoOperatorHold: () => {}, lowerPriority: () => {}, preventSleep: () => {}, mode: "codex", MODEL: {}, logDir: "fixture",
    log: (_l: string, _s: string, text: string) => f.messages.push(text),
    dashboard: undefined, dispatchAfter: () => 0, pauseForTransport: () => false,
    gh: { verifyTargetRepository: async () => {}, trustedUsers: async () => new Set(), ensureLabels: async () => {}, defaultBranch: async () => "main" },
    ensureClone: async () => {}, setInterval: () => 1, clearInterval: () => {},
    heartbeat: () => {}, githubHeartbeat: () => {}, shutdown: new AbortController(),
    tick: f.api.tick, once: true, running: new Map(), doneCount: 0, failedCount: 0,
  });
  await run();
  assert.deepEqual(f.writes, []);
  assert.equal(f.counts().wipScans, 1);
  const message = f.messages.find(s => s.startsWith("github status:"));
  assert.match(message!, /operator.*ownership verification/i);
  assert.doesNotMatch(message!, /are taken over/i);
});

test("recovery preserves milestone scope and local running/setup holds", async () => {
  const f = fixture();
  await f.api.recoverStale(undefined);
  assert.equal(f.counts().wipScans, 0);
  f.issue.milestone.title = "v0.2.0";
  await f.api.recoverStale("v0.1.0");
  f.issue.milestone.title = "v0.1.0";
  f.api.running.set(73, Promise.resolve());
  await f.api.recoverStale("v0.1.0");
  f.api.running.clear(); f.api.setupHolds.add(73);
  await f.api.recoverStale("v0.1.0");
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.messages, []);
});

for (const outcome of ["success", "failure", "shutdown"]) {
  test(`current controller's verified claim retains ${outcome} finalization`, async () => {
    const f = fixture(undefined, true, outcome);
    await f.api.tick("main");
    await Promise.all(f.api.running.values());
    assert.equal(f.counts().pipelineRuns, 1);
    assert.equal(f.counts().removed, outcome === "success" ? 1 : 0, "failure and cancellation retain ordinary work");
    assert.ok(f.writes.some(args => args.includes("labels[]=blocked")), "claim must be installed first");
    assert.ok(f.writes.some(args => args.includes("DELETE") && args.some(a => a.endsWith("/labels/blocked"))), "owned finalization must release its claim");
    assert.deepEqual(f.issue.labels.map(l => l.name), ["nona-agent", "bug", "keep",
      ...(outcome === "shutdown" ? [] : [outcome === "success" ? "nona-agent:done" : "nona-agent:failed"])]);
    assert.equal(f.issue.state, outcome === "success" ? "CLOSED" : "OPEN");
    const final = await f.gh.readStatus(73);
    assert.equal(final.state, outcome === "shutdown" ? "released" : outcome === "success" ? "done" : "failed");
    assert.ok(f.writes.filter(args => args.includes("PATCH") || args.includes("POST")).length >= 3, "claim, owned heartbeat and final status remain active");
    const claimBody = f.writes.find(args => args.includes("POST"))!.find(s => s.startsWith("body="))!;
    assert.match(claimBody, /operator.*ownership verification/i, "working status must describe explicit recovery");
  });
}

test("an unverified agent exit stops dispatch with the ordinary claim and workspace intact", async () => {
  const f = fixture(undefined, true, "unverified-agent-exit");
  await f.api.tick("main");
  await Promise.all(f.api.running.values());
  assert.ok(f.api.shutdown.signal.aborted);
  assert.equal(f.counts().removed, 0);
  assert.ok(f.issue.labels.some(l => l.name === "blocked"));
  assert.ok(f.messages.some(s => s.includes("PID 7311")));
  assert.ok(!f.writes.some(args => args.includes("DELETE")));
});

for (const outcome of ["draft", "base-changed", "handoff", "dirty", "post-review-drift", "post-publication-drift"]) {
  test(`ordinary ${outcome} after claimed execution preserves the workspace and cannot close or issue a verified receipt`, async () => {
    const f = fixture(status({ state: "done", note: "historical" }), true, outcome);
    const prior = structuredClone(f.comments);
    await f.api.tick("main"); await Promise.all(f.api.running.values());
    assert.equal(f.counts().pipelineRuns, 1);
    assert.equal(f.issue.state, "OPEN");
    assert.equal(f.counts().removed, 0);
    assert.deepEqual(f.comments.slice(0, prior.length), prior);
    assert.ok(!f.comments.some(c => c.body.includes("verifiedHead")));
    if (outcome === "handoff") {
      assert.ok(f.issue.labels.some(l => l.name === "blocked"));
      assert.ok(!f.issue.labels.some(l => l.name === "nona-agent:failed" || l.name === "nona-agent:done"));
    }
  });
}

test("a transport error preparing a workspace before claim backs off and permits a fresh poll", async () => {
  const f = fixture(undefined, true, "network-before-claim");
  await f.api.tick("main"); await Promise.all(f.api.running.values());
  assert.deepEqual(f.writes, []);
  assert.equal(f.api.setupHolds.size, 0);
  await f.api.tick("main");
  assert.equal(f.counts().queueScans, 1, "network pause prevents a retry storm");
  f.api.resume();
  await f.api.tick("main"); await Promise.all(f.api.running.values());
  assert.equal(f.counts().pipelineRuns, 1);
  assert.equal(f.issue.state, "CLOSED");
});

test("a pause arriving during inventory prevents dispatch from that poll", async () => {
  const f = fixture(undefined, true);
  f.gh.isAuthorized = async () => { f.api.onNetwork(); return { ok: true }; };
  await f.api.tick("main"); await Promise.all(f.api.running.values());
  assert.deepEqual(f.writes, []);
  assert.equal(f.counts().pipelineRuns, 0);
});

test("an eligible worker starts before processing the remaining inventory, with no duplicate dispatch", async () => {
  const f = fixture(undefined, true);
  const later = { ...f.issue, number: 74 };
  f.gh.listFreeIssues = async () => [later, f.issue, f.issue];
  let startedBeforeNext = false;
  f.gh.isAuthorized = async (issue: { number: number }) => {
    if (issue.number === 74) startedBeforeNext = f.api.running.has(73);
    return { ok: true };
  };
  await f.api.tick("main"); await Promise.all(f.api.running.values());
  assert.ok(startedBeforeNext, "issue 73 should start before any slow check for 74");
  assert.equal(f.counts().pipelineRuns, 1);
  assert.equal(f.issue.state, "CLOSED");
});

for (const reason of ["network error", "gh: HTTP 503", "gh: API rate limit exceeded (HTTP 403)", "HTTP 429"]) {
  test("stop the remaining queue scan on a transport failure: " + reason, async () => {
    const f = fixture(undefined, true);
    let requests = 0, checks = 0;
    f.gh.listFreeIssues = async () => {
      requests++;
      return [f.issue, { ...f.issue, number: 74 }];
    };
    f.gh.isAuthorized = async () => { checks++; throw new Error(reason); };
    await f.api.tick("main"); await f.api.tick("main");
    assert.equal(checks, 1);
    assert.equal(requests, 1);
    assert.ok(!f.messages.some(m => m.includes("a trusted user can comment")));
    assert.deepEqual(f.writes, []);
  });
}
test("a confirmed GitHub reset replaces estimates and preserves independent pauses", () => {
  const { api } = fixture(undefined, true);
  api.onGitHubLimit();
  assert.equal(api.dispatchAfter(), now + 30 * 60_000);
  api.onGitHubLimit(now + 61_000);
  api.onGitHubLimit();
  assert.equal(api.dispatchAfter(), now + 61_000);
  api.onRateLimit(now + 120_000);
  api.onGitHubLimit(now + 90_000);
  assert.equal(api.dispatchAfter(), now + 120_000);
});
test("isolated authorization errors still let the controller consider other work", async () => {
  const f = fixture(undefined, true);
  f.gh.listFreeIssues = async () => [{...f.issue, number: 72}, f.issue];
  f.gh.isAuthorized = async (i: { number: number }) => {
    if (i.number === 72) throw new Error("invalid comment metadata");
    return {ok:true};
  };
  await f.api.tick("main"); await Promise.all(f.api.running.values());
  assert.ok(f.messages.some(s => /authorization.*invalid comment metadata/i.test(s)));
  assert.equal(f.issue.state, "CLOSED");
});
