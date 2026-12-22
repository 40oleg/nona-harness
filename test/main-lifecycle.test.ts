import assert from "node:assert/strict";
import { ordinaryResponse, type OrdinaryFixture } from "./ordinary-api.fixture.js";
import { after, beforeEach, mock, test } from "node:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as pause } from "node:timers/promises";
import { EventEmitter, once } from "node:events";

// Hosted Windows can expose TEMP through an 8.3 alias. The clean-path case
// exercises normal removal under the same canonical-path policy as production.
const tempRoot = realpathSync.native(tmpdir());
const directory = mkdtempSync(join(tempRoot, "nona-main-lifecycle-"));
Object.assign(process.env, {
  NONA_REPO: "40oleg/lifecycle-fixture", NONA_PROVIDER: "codex", NONA_WORKDIR: directory, NONA_BASE_BRANCH: "main",
  NONA_WORK_AHEAD: "0", NONA_AUTO_RELEASE: "false", NONA_AUTO_MERGE: "false",
  NONA_PREVENT_SLEEP: "false", NONA_PRIORITY: "normal", NONA_MAX_PARALLEL: "1", NONA_CLAIM_LABEL: "blocked",
  NONA_DASHBOARD: "false",
});
const retained = join(directory, "repos", "40oleg__lifecycle-fixture", "worktrees", "issue-41");
mkdirSync(retained, { recursive: true });
const retainedFiles = { "implementation.ts": "uncommitted implementation\r\n", "index-sentinel": "unmerged index bytes", "commit-sentinel": "unpublished commit bytes" };
for (const [name, body] of Object.entries(retainedFiles)) writeFileSync(join(retained, name), body);
const issue = () => ({ number: 41, title: "Implementation", body: "", url: "https://example.test/issues/41",
  state: "OPEN", author: { login: "owner" }, assignees: [], milestone: { number: 5, title: "v0.1.0" },
  labels: [{ name: "nona-agent" }, { name: "bug" }, { name: "keep" }] });
const history = [{ id: 10, body: '<!-- nona-status {"state":"done","note":"historical bytes"} -->', user: { login: "old-worker" } },
  { id: 11, body: "unrelated comment\r\nkeep bytes", user: { login: "owner" } }];
let liveIssue: ReturnType<typeof issue>, comments: typeof history;
let requests: string[][], events: string[], messages: string[];
let failure: string, handoff: boolean;
let ordinaryRun: "failure" | "shutdown" | "clean" | "ignored" | undefined;
let ordinaryDir: string;
let timeline: OrdinaryFixture["events"];
let uncertainComments: typeof history | undefined;
let pollsSeen: number, wipPollsSeen: number;
let duringFetch: (() => Promise<void>) | undefined;
let duringWipList: ((poll: number) => Promise<void>) | undefined;
let duringFreeList: ((poll: number) => void) | undefined;
let afterActivityDelete: (() => void) | undefined;
let snapshot: ReturnType<typeof issue>;
const activity = new Map<number, any>();
const controllerEvents = new EventEmitter();
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function recordMessage(text: string) {
  messages.push(text);
  if (text.startsWith("setup held:")) events.push("setup-held");
  if (text.startsWith("bye")) controllerEvents.emit("bye");
}
function stopController() {
  const stop = process.listeners("SIGTERM").at(-1) as (() => void) | undefined;
  assert.ok(stop, "actual controller must have installed its shutdown handler");
  events.push("stop-controller");
  stop();
}

// Keep the ordinary ownership protocol, main.handle and git.createWorkspace real.
// Only process/network/model boundaries and unrelated release selection are replaced.
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    requests.push([command, ...args]);
    if (command === "git") {
      if (args[0] === "remote") return "https://github.com/40oleg/lifecycle-fixture.git";
      events.push(`git:${args.join(" ")}`);
      if (args[0] === "ls-remote") return "a".repeat(40) + "\trefs/heads/main";
      if (args[0] === "rev-parse" && (args.includes("refs/remotes/origin/main") || args[1] === "HEAD")) return "a".repeat(40);
      if (ordinaryRun) {
        if (args[0] === "worktree" && args[1] === "add") {
          ordinaryDir = args[4];
          mkdirSync(ordinaryDir, { recursive: true });
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return "nona/issue-" + liveIssue.number;
        if (args[0] === "rev-list") return "0";
        if (args[0] === "status" && args.includes("--ignored") && ordinaryRun === "ignored") return "!! raw.log";
      }
      if (args[0] === "fetch") await duringFetch?.();
      if (failure === "fetch" && args[0] === "fetch") throw new Error("workspace fetch unavailable");
      if (args[0] === "rev-parse") return "";
      return "";
    }
    assert.equal(command, "gh");
    if (args[0] === "label" || args[0] === "repo" || args[0] === "auth") return "";
    if (args[0] === "api" && args.includes("repos/40oleg/lifecycle-fixture/issues?state=open&per_page=100")) {
      return JSON.stringify({ number: liveIssue.number, kind: "issue", title: liveIssue.title,
        milestone: liveIssue.milestone.title, labels: liveIssue.labels.map(l => l.name), assignees: [] });
    }
    const rest = ordinaryResponse(args, { issue: liveIssue, comments, events: timeline, labelWrite: () => {
      events.push("claim-or-terminal-labels");
      if (failure === "claim") {
        // The server committed the label write, but the response was lost. The
        // current attempt's status subsequently grows stale while recovery polls.
        const c = comments.at(-1)!;
        c.body = c.body.replace(/"ts":"[^"]+"/, '"ts":"2000-01-01T00:00:00.000Z"');
        uncertainComments = structuredClone(comments);
        events.push("partial-claim-labels-installed", "claim-rejected");
        throw new Error("claim delivery unavailable");
      }
    } });
    if (rest !== undefined) {
      if (args.includes("PATCH")) events.push("status-patch");
      return rest;
    }
    if (args[0] === "api" && args.includes("--jq") && args.some(a => a.includes("/comments?")))
      return comments.map(c => JSON.stringify(c)).join("\n");
    if (args[0] === "issue" && args[1] === "comment") return "";
    if (args[0] === "issue" && args[1] === "list") {
      if (!args.includes("--search")) {
        ++wipPollsSeen; await duringWipList?.(wipPollsSeen);
        return JSON.stringify(liveIssue.labels.some(l => l.name === "nona-agent:wip") ? [liveIssue] : []);
      }
      ++pollsSeen; duringFreeList?.(pollsSeen);
      return JSON.stringify([snapshot]);
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (failure === "metadata") throw new Error("ownership metadata unavailable");
      if (failure === "unknown") return JSON.stringify({ ...liveIssue, assignees: undefined });
      return JSON.stringify(liveIssue);
    }
    throw new Error(`unexpected process boundary: ${command} ${args.join(" ")}`);
  },
} });
mock.module("../src/release.ts", { namedExports: {
  currentVersion: async () => "v0.1.0", ensureMilestone: async () => "v0.1.0",
  workAheadVersions: async () => [], dashboardReleaseScopes: async () => [], isReleaseIssue: () => false,
  tendCurrentVersion: async () => {}, maintainPRs: async () => [], manageReleases: async () => {}, releaseGate: async () => true,
} });
mock.module("../src/log.ts", { namedExports: {
  activity, logDir: directory, fmtDuration: () => "0s",
  log: (_level: string, _scope: string, text: string) => recordMessage(text),
  forIssue: () => ({ info: recordMessage, warn: recordMessage, error: recordMessage }),
  setPhase: (n: number, phase: string) => activity.set(n, { issue: n, phase, startedAt: Date.now(), lastEventAt: Date.now(), costUsd: 0 }),
} });
mock.module("../src/agent.ts", { namedExports: { NETWORK_TEXT: /network error/ } });
mock.module("../src/pipeline.ts", { namedExports: {
  StopError: class extends Error {}, runPipeline: async () => {
    events.push("model");
    if (ordinaryRun && ordinaryRun !== "clean") writeFileSync(join(ordinaryDir, "raw.log"), "local evidence");
    if (ordinaryRun === "shutdown") stopController();
    if (ordinaryRun === "failure" || ordinaryRun === "shutdown") throw new Error("fixture stopped");
    return { noChangesNeeded: true, draft: false, body: "fixture" };
  },
} });
mock.module("../src/publication.ts", { namedExports: { publishPR: async () => { events.push("publish");
  return { url: "https://example.test/pr/41", head: "a".repeat(40) }; } } });

// The selected issue is an old poll snapshot; handoff happens during actual setup.
mock.method(activity, "set", function (this: Map<number, any>, n: number, value: any) {
  if (handoff) {
    liveIssue.labels.push({ name: "blocked" });
    comments.push({ id: 99, body: '<!-- nona-status {"state":"working","host":"foreign","pid":999} -->', user: { login: "foreign" } });
  }
  return Map.prototype.set.call(this, n, value);
});
mock.method(activity, "delete", function (this: Map<number, any>, n: number) {
  const removed = Map.prototype.delete.call(this, n);
  afterActivityDelete?.();
  return removed;
});
beforeEach(() => {
  liveIssue = issue(); snapshot = structuredClone(liveIssue); comments = structuredClone(history);
  ordinaryRun = undefined; ordinaryDir = "";
  requests = []; events = []; messages = []; timeline = []; uncertainComments = undefined; failure = ""; handoff = false; activity.clear();
  pollsSeen = wipPollsSeen = 0; duringFetch = duringWipList = duringFreeList = afterActivityDelete = undefined;
});

let run = 0;
async function onePoll(continuous = false) {
  const processEvents: EventEmitter = process;
  const signals = ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"] as const;
  const previous = signals.map(s => new Set(processEvents.listeners(s)));
  const argv = [...process.argv];
  if (continuous) process.argv.splice(0, process.argv.length, ...process.argv.filter(s => s !== "--once"));
  else process.argv.push("--once");
  try {
    await import(`../src/main.js?setup=${++run}`);
    // The deadline only bounds a broken fixture; completion is an observed event.
    if (!messages.some(s => s.startsWith("bye"))) await once(controllerEvents, "bye", { signal: AbortSignal.timeout(400) });
    assert.ok(messages.some(s => s.startsWith("bye")), "actual one-poll controller must settle");
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    signals.forEach((s, i) => processEvents.listeners(s).forEach(fn => { if (!previous[i].has(fn)) processEvents.removeListener(s, fn as (...args: any[]) => void); }));
  }
}
function assertHeld() {
  assert.equal(activity.size, 0, "setup activity must always be removed");
  assert.ok(messages.some(s => /setup held/i.test(s)), "report an accurate held setup terminal, not a running/released worker");
  assert.ok(!events.includes("model")); assert.ok(!events.includes("publish"));
  assert.ok(!requests.some(r => r[0] === "git" && r.includes("remove")), "no retained or uncertain workspace removal");
  for (const [name, body] of Object.entries(retainedFiles)) assert.equal(readFileSync(join(retained, name), "utf8"), body);
  assert.deepEqual(readdirSync(retained).sort(), Object.keys(retainedFiles).sort());
}
for (const foreign of [false, true]) {
  test(`actual initial dispatch holds retained workspace refusal before claiming${foreign ? " with a concurrent foreign handoff" : ""}`, async () => {
    handoff = foreign;
    await onePoll();
    assertHeld();
    assert.ok(!events.includes("claim-or-terminal-labels"));
    assert.ok(!events.includes("status-patch"));
    assert.deepEqual(comments.slice(0, 2), history);
    assert.deepEqual(liveIssue.labels.map(l => l.name), foreign ? ["nona-agent", "bug", "keep", "blocked"] : ["nona-agent", "bug", "keep"]);
    if (foreign) assert.match(comments.at(-1)!.body, /"host":"foreign"/);
  });
}
for (const problem of ["fetch", "metadata", "unknown", "claim"]) {
  test(`actual initial dispatch holds ${problem} setup uncertainty without a false release`, async () => {
    // A different issue has no retained directory, so exercise errors beyond the refusal.
    liveIssue.number = snapshot.number = 42;
    failure = problem;
    await onePoll();
    assertHeld();
    assert.deepEqual(comments.slice(0, history.length), history);
    assert.equal(comments.length, history.length + Number(problem === "claim"));
    assert.ok(!events.includes("status-patch"));
    assert.ok(!requests.some(r => r.includes("--remove-label") || r.includes("DELETE")), "unknown ownership must not authorize unclaim");
    assert.deepEqual(liveIssue.labels.map(l => l.name), problem === "claim" ? ["nona-agent", "bug", "keep", "nona-agent:wip", "blocked"] : ["nona-agent", "bug", "keep"]);
    if (problem !== "claim") assert.ok(!events.includes("claim-or-terminal-labels"));
  });
}

test("actual initial dispatch suppresses ordinary status heartbeats until setup has a verified claim", async () => {
  liveIssue.number = snapshot.number = 42; failure = "fetch";
  let refresh: (() => void) | undefined;
  const { config } = await import("../src/config.js");
  const interval = globalThis.setInterval;
  const timer = mock.method(globalThis, "setInterval", (fn: any, delay: any, ...args: any[]) => {
    if (delay === config.ghHeartbeatMin * 60_000) refresh = fn;
    return interval(fn, delay, ...args);
  });
  duringFetch = async () => { assert.ok(refresh); refresh(); await pause(2); };
  try { await onePoll(); } finally { timer.mock.restore(); }
  assertHeld(); assert.deepEqual(comments, history);
  assert.ok(!events.includes("status-patch"));
});

test("paused ticks retain the last failed poll until GitHub can be queried again", async t => {
  const { config } = await import("../src/config.js");
  const { Dashboard } = await import("../src/dashboard.js");
  const previous = { dashboard: config.dashboard, dashboardPort: config.dashboardPort, pollIntervalSec: config.pollIntervalSec };
  Object.assign(config, { dashboard: true, dashboardPort: 0, pollIntervalSec: 0 });
  let dashboard: InstanceType<typeof Dashboard> | undefined;
  const finish = Dashboard.prototype.pollFinished;
  const polls = t.mock.method(Dashboard.prototype, "pollFinished", function (this: InstanceType<typeof Dashboard>, ok: boolean) {
    dashboard = this;
    finish.call(this, ok);
  });
  // HTTP 500 triggers the transport pause without retrying the individual read.
  duringFreeList = () => { throw new Error("HTTP 500"); };
  const controller = onePoll(true);
  try {
    while (!dashboard) await Promise.race([pause(1), controller.then(() => assert.fail("missing failed poll"))]);
    const failed = dashboard.snapshot();
    assert.equal(failed.phase, "paused");
    assert.equal(failed.pollError, true);
    assert.equal(failed.lastPoll, "failed");
    // Observe an actual subsequent scheduling cycle, independent of timer granularity.
    while (dashboard.snapshot().nextPollAt <= failed.nextPollAt) {
      await Promise.race([pause(1), controller.then(() => assert.fail("missing paused tick"))]);
    }
    const paused = dashboard.snapshot();
    assert.equal(polls.mock.callCount(), 1);
    assert.equal(pollsSeen, 1);
    assert.equal(paused.pollError, true);
    assert.equal(paused.pollAt, failed.pollAt);
    assert.equal(paused.lastPoll, failed.lastPoll);
    assert.equal(paused.throughput?.lastPollMs, failed.throughput?.lastPollMs);
  } finally {
    Object.assign(config, previous);
    stopController();
    await controller;
  }
});

test("normal controller startup serves the dashboard during real dispatch and closes it on shutdown", async () => {
  const { config } = await import("../src/config.js");
  const previous = { dashboard: config.dashboard, port: config.dashboardPort };
  config.dashboard = true;
  config.dashboardPort = 0;
  liveIssue.number = snapshot.number = 42;
  failure = "fetch";
  let url: string | undefined;
  let status: any;
  duringFetch = async () => {
    url = messages.find(message => message.startsWith("dashboard: "))?.split(" ")[1];
    try {
      if (url) status = await (await fetch(url + "/api/status")).json();
    } finally { stopController(); }
  };
  try {
    await onePoll(true);
    assert.ok(url, "controller must announce its actual dashboard URL");
    assert.equal(status?.running, 1);
    assert.equal(status?.workers[0].issue, 42);
    assert.equal(status?.workers[0].phase, "setup");
    assert.equal(status?.currentVersion, null, "mocked version selection has no dashboard observation");
    assert.ok(status.tasks.some((task: any) => task.number === 42));
    // The controller closes after draining jobs and logging bye.
    let closed = false;
    for (let i = 0; i < 20; i++) {
      try { await fetch(url + "/api/status"); await pause(10); }
      catch { closed = true; break; }
    }
    assert.ok(closed, "dashboard must stop with the controller");
  } finally {
    config.dashboard = previous.dashboard;
    config.dashboardPort = previous.port;
  }
});

for (const label of ["blocked", "nona-agent:done"]) {
  test(`actual initial dispatch rechecks ${label} arriving during preparation before ordinary claiming`, async () => {
    liveIssue.number = snapshot.number = 42;
    duringFetch = async () => { liveIssue.labels.push({ name: label }); };
    await onePoll();
    assertHeld();
    assert.deepEqual(liveIssue.labels.map(l => l.name), ["nona-agent", "bug", "keep", label]);
    assert.deepEqual(comments, history);
    assert.ok(!events.includes("claim-or-terminal-labels")); assert.ok(!events.includes("status-patch"));
  });
}

for (const delayedPreparation of [false, true]) {
  test(`actual initial dispatch keeps a partial uncertain claim out of subsequent stale recovery${delayedPreparation ? " with deferred preparation" : ""}`, async (t) => {
    liveIssue.number = snapshot.number = 42; failure = "claim";
    const priorComments = structuredClone(comments);
    const setupCleared = deferred(), preparationEntered = deferred(), finishPreparation = deferred();
    afterActivityDelete = () => { events.push("setup-activity-cleared"); setupCleared.resolve(); };
    if (delayedPreparation) duringFetch = async () => {
      events.push("preparation-entered"); preparationEntered.resolve();
      await finishPreparation.promise;
      events.push("preparation-resumed");
    };
    const { config } = await import("../src/config.js");
    let heartbeat: (() => void) | undefined;
    const intervalFn = globalThis.setInterval;
    const timer = mock.method(globalThis, "setInterval", (fn: any, delay: any, ...args: any[]) => {
      if (delay === config.heartbeatSec * 1000) heartbeat = fn;
      return intervalFn(fn, delay, ...args);
    });
    duringWipList = async poll => {
      if (poll === 1) return;
      assert.equal(poll, 2);
      if (delayedPreparation) {
        await preparationEntered.promise;
        assert.equal(pollsSeen, 1, "second recovery is waiting while preparation is still pending");
        assert.ok(activity.has(42));
        assert.ok(!events.includes("claim-or-terminal-labels"));
        assert.ok(!events.includes("stop-controller"));
        assert.deepEqual(liveIssue.labels.map(l => l.name), ["nona-agent", "bug", "keep"]);
        events.push("recovery-waiting-for-preparation");
        finishPreparation.resolve();
      }
      await setupCleared.promise;
      // activity.delete is inside handle.finally. The enclosing catch/finally job
      // chain still has microtasks to run, including running.delete. A new turn
      // drains those jobs; the REAL heartbeat proves running no longer masks the
      // setupHolds guard before the fresh WIP response reaches recoverStale.
      await nextTurn();
      assert.ok(heartbeat); heartbeat();
      assert.match(messages.at(-1)!, /running=0\/1/);
      assert.equal(activity.size, 0);
      assert.ok(messages.some(s => s.startsWith("setup held: claim delivery unavailable")));
      assert.equal(requests.filter(r => r.includes("labels[]=blocked")).length, 1);
      assert.deepEqual(liveIssue.labels.map(l => l.name), ["nona-agent", "bug", "keep", "nona-agent:wip", "blocked"]);
      assert.deepEqual(comments.slice(0, priorComments.length), priorComments);
      assert.deepEqual(comments, uncertainComments);
      assert.match(comments.at(-1)!.body, /2000-01-01/);
      events.push("job-drained", "recovery-wip-returned");
    };
    duringFreeList = poll => {
      if (poll === 2) {
        // tick awaits recoverStale before it scans the free queue, so stopping
        // here cannot prevent the recovery whose response was gated above.
        events.push("recovery-completed"); stopController();
      }
    };
    const interval = config.pollIntervalSec; config.pollIntervalSec = 0;
    try { await onePoll(true); } finally { config.pollIntervalSec = interval; timer.mock.restore(); finishPreparation.resolve(); }
    assert.equal(pollsSeen, 2, "exercise the next real poll and stale recovery");
    assert.equal(wipPollsSeen, 2);
    const expectedOrder = [
      ...(delayedPreparation ? ["preparation-entered", "recovery-waiting-for-preparation", "preparation-resumed"] : []),
      "partial-claim-labels-installed", "claim-rejected", "setup-held", "setup-activity-cleared",
      "job-drained", "recovery-wip-returned", "recovery-completed", "stop-controller",
    ];
    assert.deepEqual(events.filter(e => expectedOrder.includes(e)), expectedOrder);
    t.diagnostic(`observed order: ${expectedOrder.join(" -> ")}; heartbeat running=0/1 before recovery`);
    assertHeld();
    assert.ok(!requests.some(r => r.includes("--remove-label") || r.includes("DELETE")), "uncertain claims must survive the next poll");
    assert.deepEqual(liveIssue.labels.map(l => l.name), ["nona-agent", "bug", "keep", "nona-agent:wip", "blocked"]);
    assert.deepEqual(comments.slice(0, priorComments.length), priorComments);
    assert.deepEqual(comments, uncertainComments);
    assert.ok(!events.includes("status-patch"));
  });
}

for (const [index, outcome] of (["failure", "shutdown", "clean", "ignored"] as const).entries()) {
  test(`ordinary controller ${outcome} preserves local evidence or verifies a clean worktree removal`, async () => {
    ordinaryRun = outcome;
    liveIssue.number = snapshot.number = 80 + index;
    await onePoll();
    assert.ok(events.includes("model"), messages.join("\n"));
    assert.equal(liveIssue.state, ["clean", "ignored"].includes(outcome) ? "CLOSED" : "OPEN");
    const remove = requests.filter(r => r[0] === "git" && r.includes("remove"));
    if (outcome === "clean") assert.deepEqual(remove, [["git", "worktree", "remove", ordinaryDir]], messages.join("\n"));
    else {
      assert.deepEqual(remove, []);
      assert.equal(readFileSync(join(ordinaryDir, "raw.log"), "utf8"), "local evidence");
      assert.ok(messages.some(s => s.includes("workspace retained")));
    }
    assert.deepEqual(comments.slice(0, history.length), history);
    assert.ok(!liveIssue.labels.some(l => ["blocked", "nona-agent:wip"].includes(l.name)));
  });
}

after(() => {
  assert.equal(dirname(directory), tempRoot);
  assert.match(basename(directory), /^nona-main-lifecycle-[a-z0-9]{6}$/i);
  assert.equal(realpathSync.native(directory).toLowerCase(), resolve(directory).toLowerCase());
  const check = (path: string) => {
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name); assert.equal(lstatSync(child).isSymbolicLink(), false);
      if (entry.isDirectory()) check(child);
    }
  };
  check(directory); rmSync(directory, { recursive: true });
});

for (const [index, scenario] of ["approved", "prefix", "revoked", "deleted", "changed-author"].entries()) {
  test("ordinary approval checked through real dispatch: " + scenario, async () => {
    ordinaryRun = "clean";
    liveIssue.number = snapshot.number = 150 + index;
    liveIssue.author.login = snapshot.author.login = "contributor";
    comments.push({ id: 51, user: { login: "owner" }, body: scenario === "prefix" ? "/nona approved?" : "/NONA approve\nProceed" });
    duringFetch = async () => {
      if (scenario === "revoked") comments.at(-1)!.body = "Please hold";
      if (scenario === "deleted") comments.pop();
      if (scenario === "changed-author") liveIssue.author.login = "other";
    };
    await onePoll();
    if (scenario === "approved") {
      assert.ok(events.includes("model"), messages.join("\n"));
      assert.equal(liveIssue.state, "CLOSED");
    } else {
      assert.ok(!events.includes("model"));
      assert.ok(!events.includes("claim-or-terminal-labels"));
      assert.ok(!requests.some(r => r.includes("POST")), "no claim may be created");
      assert.equal(liveIssue.state, "OPEN");
    }
  });
}
