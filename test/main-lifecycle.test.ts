import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import * as children from "node:child_process";
import * as filesystem from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { setImmediate as nextTurn, setTimeout as pause } from "node:timers/promises";
import { EventEmitter, once } from "node:events";
import { createHash } from "node:crypto";

const directory = mkdtempSync(join(tmpdir(), "nona-main-lifecycle-"));
Object.assign(process.env, {
  NONA_REPO: "40oleg/lifecycle-fixture", NONA_PROVIDER: "codex", NONA_WORKDIR: directory,
  NONA_BASE_BRANCH: "", // Exercise real default-branch discovery regardless of the runner's environment.
  NONA_WORK_AHEAD: "0", NONA_AUTO_RELEASE: "false", NONA_AUTO_MERGE: "false",
  NONA_PREVENT_SLEEP: "false", NONA_PRIORITY: "normal", NONA_MAX_PARALLEL: "1", NONA_CLAIM_LABEL: "blocked",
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
let pollsSeen: number, wipPollsSeen: number;
let duringFetch: (() => Promise<void>) | undefined;
let duringWipList: ((poll: number) => Promise<void>) | undefined;
let duringFreeList: ((poll: number) => void) | undefined;
let afterActivityDelete: (() => void) | undefined;
let snapshot: ReturnType<typeof issue>;
let materialized = false;
let cleanupProblem = "", localHead = "a".repeat(40);
let remoteHead = localHead;
let maintenanceKind = "", maintenanceDirty = false;
let claimEvents: any[] = [];
let maintenanceFault = "", archiveFaultApplied = false;
let maintenanceAbort: AbortController | undefined;
let implementationError: Error | undefined;
let pendingRemoval: (() => Promise<void>) | undefined;
let lateMutation = "", lateApplied = false, receiptCollision = false;
let lateActivity: [number, any][] = [];
let lateStatusCount = 0;
class FixtureStop extends Error {
  constructor(public stop: string, public resetsAt?: number) { super(`original ${stop} stop`); }
}
const fixturePR = "https://github.com/40oleg/lifecycle-fixture/pull/71";
const dependencyPaths = ["work/raw.log", "node_modules/package/index.js", "node_modules/.bin/tool"];
const rawEvidence = Buffer.from("original ignored RED\r\nGREEN\u0000bytes\n");
function removeOwnedFixture(path: string) {
  assert.ok(resolve(path).startsWith(resolve(directory) + sep));
  assert.equal(realpathSync(path).toLowerCase(), resolve(path).toLowerCase());
  const check = (p: string) => {
    assert.equal(lstatSync(p).isSymbolicLink(), false);
    for (const e of readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) check(join(p, e.name));
  };
  check(path); rmSync(path, { recursive: true });
}
function archivedBytes(path: string): Buffer[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).flatMap(e => e.isDirectory()
    ? archivedBytes(join(path, e.name)) : [readFileSync(join(path, e.name))]);
}
function saveNormalProof(kind: string, storage: string) {
  const destination = process.env.PRIVATE70_EVIDENCE_DIR;
  if (!destination) return;
  assert.equal(resolve(destination), resolve("work/private70-implementation"));
  const attempts = readdirSync(storage).sort().slice(-2).map(attempt => {
    const dir = join(storage, attempt);
    const files = ["manifest.json", "receipt.json", "files/work/raw.log", "files/node_modules/package/index.js"].map(path => {
      const bytes = readFileSync(join(dir, path));
      return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") };
    });
    return { attempt, files };
  });
  // Flush actual synthetic archive bytes/receipts before the following assertions
  // and before fixture teardown. This is new test evidence, never old638 recovery.
  writeFileSync(join(destination, `proof-${process.env.PRIVATE70_RUN_ID}-${kind}-${process.pid}.json`),
    JSON.stringify({ schemaVersion: 1, synthetic: true, kind, attempts }, null, 2), { flag: "wx" });
}
mock.module("node:child_process", { namedExports: {
  spawn: children.spawn,
  execFile: (_cmd: string, args: string[], _options: any, cb: any) => {
    assert.equal(args[0], "ls-files");
    cb(null, args.includes("--ignored") ? dependencyPaths.map(p => p + "\0").join("") : "", ""); return {};
  },
} });
mock.module("node:fs/promises", { namedExports: {
  ...filesystem,
  lstat: async (p: string) => {
    if (receiptCollision && p.endsWith("receipt.json") && !existsSync(p)) writeFileSync(p, "foreign lifecycle receipt\r\n", { flag: "wx" });
    const s = await filesystem.lstat(p);
    if (materialized && p.endsWith(join("node_modules", ".bin", "tool"))) {
      s.isSymbolicLink = () => true; s.isFile = () => false; s.isDirectory = () => false;
    }
    return s;
  },
  readlink: async (p: string) => materialized && p.endsWith(join("node_modules", ".bin", "tool")) ? "../package/index.js" : filesystem.readlink(p),
  readFile: async (p: string, ...args: any[]) => {
    const bytes = await (filesystem.readFile as any)(p, ...args);
    if (lateMutation && p.endsWith("manifest.json") && !lateApplied) {
      const receipt = join(dirname(p), "receipt.json");
      if (existsSync(receipt) && JSON.parse(readFileSync(receipt, "utf8")).reason === "destructive removal dispatch pending") {
        lateApplied = true;
        lateActivity = structuredClone([...activity]);
        lateStatusCount = events.filter(e => e === "status-patch").length;
        if (lateMutation === "source") writeFileSync(join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log"), "late diagnostic original\r\n\0");
        if (lateMutation === "ABA") claimEvents.push(...["labeled", "unlabeled"].map((event, i) => ({ id: 900 + i, event, label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() })));
        if (lateMutation === "nonce") comments.at(-1)!.body = comments.at(-1)!.body.replace(/"nonce":"[^"]+"/, '"nonce":"late-foreign"');
        if (lateMutation === "cancel") maintenanceAbort!.abort();
      }
    }
    if (maintenanceKind && p.endsWith("manifest.json") && !archiveFaultApplied) {
      archiveFaultApplied = true;
      if (maintenanceFault === "ABA") claimEvents.push(...["labeled", "unlabeled"].map((event, i) => ({ id: 500 + i, event, label: { name: "blocked" }, actor: { login: "foreign" }, created_at: new Date().toISOString() })));
      if (maintenanceFault === "nonce") comments.at(-1)!.body = comments.at(-1)!.body.replace(/"nonce":"[^"]+"/, '"nonce":"foreign"');
      if (maintenanceFault === "cancel") maintenanceAbort!.abort();
      if (maintenanceFault === "source") writeFileSync(join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log"), "changed after archive");
    }
    return bytes;
  },
} });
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

// Keep main.handle, github.claim/status/terminal helpers AND git.createWorkspace real.
// Only process/network/model boundaries and unrelated release selection are replaced.
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    requests.push([command, ...args]);
    if (command === "git") {
      if (args[0] === "remote") return "https://github.com/40oleg/lifecycle-fixture.git";
      events.push(`git:${args.join(" ")}`);
      if (args[0] === "fetch") await duringFetch?.();
      if (failure === "fetch" && args[0] === "fetch") throw new Error("workspace fetch unavailable");
      if (materialized) {
        if (lateApplied && lateMutation === "dirty" && args[0] === "status") return " M tracked-late.ts";
        if (args[0] === "worktree" && args[1] === "add") {
          mkdirSync(args[4], { recursive: true });
          if (["claim", "metadata", "unknown"].includes(failure)) {
            mkdirSync(join(args[4], "work")); writeFileSync(join(args[4], "work/setup.log"), rawEvidence);
          }
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          assert.equal(resolve(args[3]), resolve(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70"));
          await pendingRemoval?.(); removeOwnedFixture(args[3]);
        }
        if (args[0] === "rev-list") return failure === "nochange" ? "0" : "1";
        if (args[0] === "ls-remote") return `${args.includes("refs/heads/main") ? "c".repeat(40) : remoteHead}\t${args[3]}`;
        if (args[0] === "push") remoteHead = localHead;
        if (maintenanceKind && args.includes("merge")) { maintenanceDirty = true; throw new Error("fixture merge conflict"); }
        if (maintenanceKind && args[0] === "status") return maintenanceDirty ? " M product.ts" : "";
        if (maintenanceKind && args.includes("commit")) { maintenanceDirty = false; localHead = "d".repeat(40); }
        if (args[0] === "rev-parse" && args.includes("--git-path")) return "absent-merge";
        if (args[0] === "rev-parse" && args.includes("MERGE_HEAD")) throw new Error("no merge");
        if (args[0] === "rev-parse") return args.includes("--abbrev-ref") ? "nona/issue-70" : localHead;
      }
      if (args[0] === "rev-parse") return "";
      return "";
    }
    assert.equal(command, "gh");
    if (args[0] === "repo" && args[1] === "view") {
      assert.deepEqual(args, ["repo", "view", "40oleg/lifecycle-fixture", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"]);
      return "main";
    }
    if (args[0] === "label" || args[0] === "repo" || args[0] === "auth") return "";
    if (args[0] === "api" && args[1] === "user") return args.includes("--jq") ? "owner" : JSON.stringify({ login: "owner" });
    if (args[0] === "issue" && args[1] === "list") {
      if (!args.includes("--search")) {
        ++wipPollsSeen; await duringWipList?.(wipPollsSeen);
        return JSON.stringify(liveIssue.labels.some(l => l.name === "nona-agent:wip") ? [liveIssue] : []);
      }
      ++pollsSeen; duringFreeList?.(pollsSeen);
      return JSON.stringify([snapshot]);
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (materialized && liveIssue.labels.some(l => l.name === "nona-agent:done")) {
        const fresh: any = structuredClone(liveIssue);
        if (cleanupProblem === "milestone") fresh.milestone.title = "v9.0.0";
        if (cleanupProblem === "milestone-id") fresh.milestone.number++;
        if (cleanupProblem === "state") fresh.state = "CLOSED";
        if (cleanupProblem === "assignee") fresh.assignees = [{ login: "foreign" }];
        if (cleanupProblem === "unknown-assignee") delete fresh.assignees;
        if (cleanupProblem === "blocked") fresh.labels.push({ name: "blocked" });
        if (cleanupProblem === "wip") fresh.labels.push({ name: "nona-agent:wip" });
        if (cleanupProblem === "labels") delete fresh.labels;
        return JSON.stringify(fresh);
      }
      if (failure === "metadata") throw new Error("ownership metadata unavailable");
      if (failure === "unknown") return JSON.stringify({ ...liveIssue, assignees: undefined });
      return JSON.stringify(liveIssue);
    }
    if (args[0] === "issue" && args[1] === "comment") {
      if (cleanupProblem === "terminal-error") throw new Error("original terminal delivery error");
      return "";
    }
    if (args[0] === "issue" && args[1] === "close") return "";
    if (args[0] === "issue" && args[1] === "edit") {
      events.push("claim-or-terminal-labels");
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--add-label") liveIssue.labels.push({ name: args[++i] });
        else if (args[i] === "--remove-label") { const name = args[++i]; liveIssue.labels = liveIssue.labels.filter(l => l.name !== name); }
      }
      if (failure === "claim") {
        if (args.includes("--add-label")) events.push("partial-claim-labels-installed", "claim-rejected");
        throw new Error("claim delivery unavailable");
      }
      return "";
    }
    const path = args.find(a => a.startsWith("repos/")) ?? "";
    if (materialized && path.includes("/pulls/71")) {
      const p = { number: 71, state: "open", draft: false, head: { ref: "nona/issue-70", sha: remoteHead, repo: { full_name: "40oleg/lifecycle-fixture" } },
        base: { ref: "main", sha: "c".repeat(40), repo: { full_name: "40oleg/lifecycle-fixture" } } };
      if (cleanupProblem === "head") p.head.sha = "a".repeat(40);
      if (cleanupProblem === "repo") p.head.repo.full_name = "foreign/fork";
      if (cleanupProblem === "base") p.base.ref = "foreign";
      if (cleanupProblem === "read-error") throw new Error("readback unavailable");
      return JSON.stringify(p);
    }
    if (maintenanceKind && path.endsWith("/events?per_page=100")) return JSON.stringify([claimEvents]);
    if (maintenanceKind && path.endsWith("/comments") && args.includes("POST")) {
      const c = { id: 200 + comments.length, body: args.find(a => a.startsWith("body="))!.slice(5), user: { login: "owner" } };
      comments.push(c); return JSON.stringify(c);
    }
    if (maintenanceKind && path.endsWith("/labels") && args.includes("POST")) {
      liveIssue.labels.push({ name: "blocked" });
      claimEvents.push({ id: 300 + claimEvents.length, event: "labeled", label: { name: "blocked" }, actor: { login: "owner" }, created_at: new Date().toISOString() });
      return JSON.stringify(liveIssue.labels);
    }
    if (maintenanceKind && path.endsWith("/labels/blocked") && args.includes("DELETE")) {
      liveIssue.labels = liveIssue.labels.filter(l => l.name !== "blocked");
      claimEvents.push({ id: 300 + claimEvents.length, event: "unlabeled", label: { name: "blocked" }, actor: { login: "owner" }, created_at: new Date().toISOString() });
      return JSON.stringify(liveIssue.labels);
    }
    if (args[0] === "api" && path.includes("comments?")) {
      const copy = structuredClone(comments);
      const c = copy.find(c => c.body.includes('"state":"done"') && c.id === 10);
      if (materialized && c) {
        const st = JSON.parse(c.body.match(/<!-- nona-status (\{.*?\}) -->/s)![1]);
        if (cleanupProblem === "host") st.host = "foreign";
        if (cleanupProblem === "pid") st.pid = process.pid + 1;
        if (cleanupProblem === "timestamp" || cleanupProblem === "silent-terminal") st.ts = "2000-01-01T00:00:00Z";
        if (cleanupProblem === "missing-timestamp") delete st.ts;
        if (cleanupProblem === "phase") st.phase = "working";
        if (cleanupProblem === "note") st.note = "PR: unrelated";
        c.body = `<!-- nona-status ${JSON.stringify(st)} -->`;
        if (cleanupProblem === "foreign-status") copy.push({ id: 999, body: '<!-- nona-maintenance {"state":"working","host":"foreign"} -->', user: { login: "foreign" } });
      }
      return args.includes("--slurp") ? JSON.stringify([copy]) : copy.filter(c => c.body.includes("<!-- nona-status")).map(c => JSON.stringify(c)).join("\n");
    }
    if (maintenanceKind && path.includes("/issues/comments/") && !args.includes("PATCH")) return JSON.stringify(comments.find(c => c.id === Number(path.split("/").pop())));
    if (args[0] === "api" && args.includes("PATCH")) {
      if (maintenanceKind && maintenanceFault === "terminal" && args.some(a => a.startsWith("body=") && a.includes('"state":"done"'))) {
        implementationError = new Error("original maintenance terminal error"); throw implementationError;
      }
      events.push("status-patch");
      comments.find(c => c.id === Number(path.split("/").pop()))!.body = args.find(a => a.startsWith("body="))!.slice(5);
      return maintenanceKind ? JSON.stringify(comments.find(c => c.id === Number(path.split("/").pop()))) : "";
    }
    throw new Error(`unexpected process boundary: ${command} ${args.join(" ")}`);
  },
} });
mock.module("../src/release.ts", { namedExports: {
  currentVersion: async () => "v0.1.0", ensureMilestone: async () => "v0.1.0",
  tendCurrentVersion: async () => {}, maintainPRs: async () => [], manageReleases: async () => {}, releaseGate: async () => true,
} });
mock.module("../src/log.ts", { namedExports: {
  activity, logDir: directory, fmtDuration: () => "0s",
  log: (_level: string, _scope: string, text: string) => recordMessage(text),
  forIssue: () => ({ info: recordMessage, warn: recordMessage, error: recordMessage }),
  setPhase: (n: number, phase: string) => activity.set(n, { issue: n, phase, startedAt: Date.now(), lastEventAt: Date.now(), costUsd: 0 }),
} });
mock.module("../src/agent.ts", { namedExports: { NETWORK_TEXT: /network error/, runAgent: async (options: any) => {
  mkdirSync(join(options.cwd, "work"), { recursive: true });
  mkdirSync(join(options.cwd, "node_modules/package"), { recursive: true });
  mkdirSync(join(options.cwd, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(options.cwd, dependencyPaths[1]), "normal dependency bytes\r\n");
  writeFileSync(join(options.cwd, dependencyPaths[2]), "file-link metadata fixture");
  writeFileSync(join(options.cwd, "work/raw.log"), Buffer.concat([rawEvidence, Buffer.from(maintenanceKind)]));
  maintenanceDirty = true; return { ok: true, text: "fixed" };
} } });
mock.module("../src/pipeline.ts", { namedExports: {
  StopError: FixtureStop, runPipeline: async (_issue: any, ws: any) => {
    events.push("model");
    if (materialized) {
      mkdirSync(join(ws.dir, "work"), { recursive: true });
      writeFileSync(join(ws.dir, "work", "raw.log"), rawEvidence);
      mkdirSync(join(ws.dir, "node_modules/package"), { recursive: true });
      mkdirSync(join(ws.dir, "node_modules/.bin"), { recursive: true });
      writeFileSync(join(ws.dir, dependencyPaths[1]), "normal dependency bytes\r\n");
      writeFileSync(join(ws.dir, dependencyPaths[2]), "file-link metadata fixture");
      if (failure === "implementation") throw new Error("original implementation failure");
      if (["network", "rate_limit", "billing"].includes(failure)) { implementationError = new FixtureStop(failure); throw implementationError; }
      if (failure === "abort") { implementationError = new Error("original abort error"); stopController(); throw implementationError; }
    }
    return { noChangesNeeded: true, body: "fixture" };
  },
} });
mock.module("../src/publication.ts", { namedExports: {
  publishPR: async () => { events.push("publish"); localHead = remoteHead = "b".repeat(40); return fixturePR; },
  pushWithVerifiedLabels: async (_issue: any, ws: any, guard: any) => {
    const git = await import("../src/git.js"); await git.push(ws, guard, true);
  },
} });
const realGH = await import("../src/github.js");
mock.module("../src/github.ts", { namedExports: {
  ...realGH,
  listTags: async () => [],
  listMilestones: async () => [{ number: 5, title: "v0.1.0", state: "open", open_issues: 1, closed_issues: 0 }],
  issuesInMilestone: async () => [{ number: 70, title: "Implementation", state: "OPEN", labels: [], createdAt: "2026-11-02T00:00:00Z" }],
  listHarnessPRs: async () => [{ number: 71, url: fixturePR, headRefName: "nona/issue-70", headRefOid: localHead, isDraft: false,
    mergeable: maintenanceKind === "conflicts" ? "CONFLICTING" : "MERGEABLE", mergeStateStatus: maintenanceKind === "conflicts" ? "DIRTY" : "CLEAN",
    statusCheckRollup: [{ name: "targeted", status: "COMPLETED", conclusion: "FAILURE" }] }],
  countPRComments: async () => 0, commentPR: async () => {}, failedChecksLog: async () => "fixture CI log",
} });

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
  const prior = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70");
  if (existsSync(prior)) removeOwnedFixture(prior);
  liveIssue = issue(); snapshot = structuredClone(liveIssue); comments = structuredClone(history);
  requests = []; events = []; messages = []; failure = ""; handoff = false; activity.clear();
  pollsSeen = wipPollsSeen = 0; duringFetch = duringWipList = duringFreeList = afterActivityDelete = undefined;
  materialized = false;
  cleanupProblem = ""; localHead = "a".repeat(40);
  remoteHead = localHead;
  maintenanceKind = ""; maintenanceDirty = false; claimEvents = [];
  maintenanceFault = ""; archiveFaultApplied = false; maintenanceAbort = undefined; implementationError = undefined; pendingRemoval = undefined;
  lateMutation = ""; lateApplied = false; receiptCollision = false;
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
    if (!messages.some(s => s.startsWith("bye"))) await once(controllerEvents, "bye", { signal: AbortSignal.timeout(materialized ? 4000 : 400) });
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
for (const failed of [false, true]) {
  test(`private70 actual initial finally preserves ignored original bytes (${failed ? "failure" : "publication"})`, async () => {
    materialized = true; liveIssue.number = snapshot.number = 70;
    if (failed) failure = "implementation";
    await onePoll();
    const source = join(directory, "repos", "40oleg__lifecycle-fixture", "worktrees", "issue-70", "work", "raw.log");
    const originalsSurvive = existsSync(source) && readFileSync(source).equals(rawEvidence);
    const verifiedArchiveBytes = archivedBytes(join(directory, "repos", "40oleg__lifecycle-fixture", "evidence"));
    assert.ok(originalsSurvive || verifiedArchiveBytes.some(b => b.equals(rawEvidence)),
      "lost original ignored RED/GREEN bytes: actual handle/finally force-removed the fixture with no verified archive");
    if (!failed) {
      assert.ok(verifiedArchiveBytes.length, "normal publication needs a verified archive so same-issue maintenance can prepare");
      assert.equal(existsSync(join(source, "..", "..")), false);
      assert.ok(verifiedArchiveBytes.some(b => b.equals(Buffer.from("normal dependency bytes\r\n"))));
      const receipt = verifiedArchiveBytes.map(b => { try { return JSON.parse(b.toString()); } catch { return null; } }).find(x => x?.kind === "removed");
      assert.equal(receipt.publication.head, "b".repeat(40), "capture AFTER publication's possible CI-refresh commit");
      assert.equal(receipt.publication.completion.status.host, hostname());
    }
    assert.equal(activity.size, 0);
  });
}
for (const mutation of ["source", "dirty"]) test(`private70 R1 actual initial pending-dispatch final manifest ${mutation} retains bytes and terminal`, async () => {
  materialized = true; liveIssue.number = snapshot.number = 70; lateMutation = mutation;
  await onePoll();
  assert.equal(lateApplied, true);
  assert.equal(requests.filter(r => r[0] === "git" && r.includes("remove")).length, 0);
  const source = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log");
  assert.deepEqual(readFileSync(source), mutation === "source" ? Buffer.from("late diagnostic original\r\n\0") : rawEvidence);
  assert.equal(events.filter(e => e === "status-patch").length, 2);
  assert.ok(!liveIssue.labels.some(l => l.name === "nona-agent:failed")); assert.equal(activity.size, 0);
  assert.ok(messages.some(s => /cleanup retained/.test(s)));
});
for (const failed of [false, true]) test(`private70 R2 actual initial receipt collision preserves ${failed ? "original failure" : "published terminal"}`, async () => {
  materialized = true; liveIssue.number = snapshot.number = 70; receiptCollision = true;
  if (failed) failure = "network";
  await onePoll();
  assert.equal(requests.filter(r => r[0] === "git" && r.includes("remove")).length, 0);
  assert.deepEqual(readFileSync(join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log")), rawEvidence);
  const evidence = join(directory, "repos/40oleg__lifecycle-fixture/evidence");
  const receipt = readdirSync(evidence).map(p => join(evidence, p, "receipt.json")).find(p => readFileSync(p, "utf8") === "foreign lifecycle receipt\r\n");
  assert.ok(receipt, "foreign receipt sentinel survives both warning paths");
  assert.equal(events.filter(e => e === "status-patch").length, 2); assert.equal(activity.size, 0);
  if (failed) { assert.equal(implementationError?.message, "original network stop"); assert.equal((implementationError as FixtureStop).stop, "network"); }
  else assert.ok(comments.find(c => c.id === 10)!.body.includes('"state":"done"'));
});
for (const problem of ["host", "pid", "timestamp", "missing-timestamp", "phase", "note", "silent-terminal", "milestone", "milestone-id", "state", "assignee", "unknown-assignee", "blocked", "wip", "labels", "head", "repo", "base", "read-error", "foreign-status"]) {
  test(`private70 initial completion unknown ${problem} retains bytes without ghost failure`, async () => {
    materialized = true; liveIssue.number = snapshot.number = 70; cleanupProblem = problem;
    await onePoll();
    const raw = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log");
    assert.deepEqual(readFileSync(raw), rawEvidence);
    assert.ok(messages.some(s => /cleanup.*retained/i.test(s)), "report cleanup hold separately");
    assert.ok(!liveIssue.labels.some(l => l.name === "nona-agent:failed"));
    assert.equal(events.filter(e => e === "publish").length, 1);
    assert.equal(events.filter(e => e === "status-patch").length, 2, "one working + one done, no revived heartbeat or second terminal");
    removeOwnedFixture(join(raw, "..", ".."));
  });
}
for (const problem of ["network", "rate_limit", "billing", "abort", "nochange", "claim", "metadata", "unknown"]) {
  test(`private70 actual initial ${problem} retains ignored bytes and original terminal details`, async () => {
    materialized = true; liveIssue.number = snapshot.number = 70; failure = problem;
    await onePoll();
    const issuePath = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70");
    const setup = ["claim", "metadata", "unknown"].includes(problem);
    assert.deepEqual(readFileSync(join(issuePath, setup ? "work/setup.log" : "work/raw.log")), rawEvidence);
    assert.ok(!requests.some(r => r[0] === "git" && r.includes("remove")));
    assert.equal(activity.size, 0);
    const receipts = archivedBytes(join(directory, "repos/40oleg__lifecycle-fixture/evidence"))
      .map(b => { try { return JSON.parse(b.toString()); } catch { return null; } }).filter(x => x?.issue === 70 && x.kind === "retained");
    assert.ok(receipts.length, "explicit read-back retention receipt");
    if (implementationError) {
      assert.equal(receipts.at(-1).publication.completion.message, implementationError.message);
      assert.equal(receipts.at(-1).publication.completion.stack, implementationError.stack);
      assert.equal((implementationError as any).stop, ["network", "rate_limit", "billing"].includes(problem) ? problem : undefined);
    }
    if (setup) assert.ok(!events.includes("status-patch"));
  });
}
for (const kind of ["conflicts", "ci-fix"]) {
  for (const mutation of ["source", "ABA", "nonce", "cancel", "dirty"]) test(`private70 R1 SAME-issue ${kind} pending-dispatch final manifest ${mutation} retains actual source`, async () => {
    materialized = true; liveIssue.number = snapshot.number = 70;
    await onePoll(); maintenanceKind = kind; lateMutation = mutation; maintenanceAbort = new AbortController();
    const release = await import(`../src/release.js?private70-R1-${kind}-${mutation}`);
    const [job] = await release.maintainPRs(() => false, { base: "main", mode: () => "codex", signal: maintenanceAbort.signal });
    await job.run();
    assert.equal(lateApplied, true);
    assert.equal(requests.filter(r => r[0] === "git" && r.includes("remove")).length, 1, "only earlier initial removal; no maintenance removal");
    const source = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log");
    assert.deepEqual(readFileSync(source), mutation === "source" ? Buffer.from("late diagnostic original\r\n\0") : Buffer.concat([rawEvidence, Buffer.from(kind)]));
    assert.ok(messages.some(s => /cleanup retained/.test(s))); assert.deepEqual([...activity], lateActivity, "standalone maintenance keeps its existing activity entry until the caller settles it");
    assert.ok(!liveIssue.labels.some(l => l.name === "nona-agent:failed"));
    assert.equal(events.filter(e => e === "status-patch").length, lateStatusCount, "cleanup must not publish a second terminal after the observed maintenance terminal");
  });
  test(`private70 actual initial publication then SAME-issue ${kind} preparation/publication/archival`, async () => {
    materialized = true; liveIssue.number = snapshot.number = 70;
    await onePoll();
    const issuePath = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70");
    assert.equal(existsSync(issuePath), false, "initial cleanup frees the exact fixed issue directory");
    const historyAfterInitial = structuredClone(comments);
    maintenanceKind = kind;
    // Query isolates release's selection cache; actual branchJob, claim, preparation,
    // Git guards, publication and cleanup execute with process/API boundaries mocked.
    const release = await import(`../src/release.js?private70-${kind}`);
    const jobs = await release.maintainPRs(() => false, { base: "main", mode: () => "codex", signal: new AbortController().signal });
    assert.deepEqual(jobs.map(j => j.kind), [kind]);
    await jobs[0].run();
    saveNormalProof(kind, join(directory, "repos/40oleg__lifecycle-fixture/evidence"));
    assert.equal(existsSync(issuePath), false, "maintenance also frees the same issue directory");
    assert.deepEqual(comments.slice(0, historyAfterInitial.length), historyAfterInitial, "maintenance preserves initial evidence/history");
    const bytes = archivedBytes(join(directory, "repos/40oleg__lifecycle-fixture/evidence"));
    assert.ok(bytes.some(b => b.equals(rawEvidence)));
    assert.ok(bytes.some(b => b.equals(Buffer.concat([rawEvidence, Buffer.from(kind)]))));
    assert.ok(bytes.some(b => b.equals(Buffer.from("normal dependency bytes\r\n"))));
    assert.ok(!liveIssue.labels.some(l => l.name === "blocked"));
    assert.ok(comments.at(-1)!.body.includes('"state":"done"'));
    assert.ok(requests.some(r => r[0] === "git" && r[1] === "push" && !r.includes("--force")));
  });
  for (const fault of ["ABA", "nonce", "cancel", "source", "terminal"]) test(`private70 SAME-issue ${kind} ${fault} after archive retains actual bytes/outcome`, async () => {
    materialized = true; liveIssue.number = snapshot.number = 70;
    await onePoll(); maintenanceKind = kind; maintenanceFault = fault; maintenanceAbort = new AbortController();
    const release = await import(`../src/release.js?private70-${kind}-${fault}`);
    const [job] = await release.maintainPRs(() => false, { base: "main", mode: () => "codex", signal: maintenanceAbort.signal });
    if (fault === "terminal") await assert.rejects(job.run(), error => {
      assert.equal(error, implementationError); assert.equal((error as Error).message, "original maintenance terminal error"); return true;
    }); else await job.run();
    const issuePath = join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70");
    assert.deepEqual(readFileSync(join(issuePath, "work/raw.log")), fault === "source" ? Buffer.from("changed after archive") : Buffer.concat([rawEvidence, Buffer.from(kind)]));
    assert.ok(messages.some(s => /cleanup retained/.test(s)));
    assert.equal(requests.filter(r => r[0] === "git" && r.includes("remove")).length, 1, "only earlier initial workspace removed");
    const git = await import("../src/git.js");
    await assert.rejects(git.createWorkspace(70, "main"), /retained or unknown/);
    assert.deepEqual(readFileSync(join(issuePath, "work/raw.log")), fault === "source" ? Buffer.from("changed after archive") : Buffer.concat([rawEvidence, Buffer.from(kind)]));
  });
}
async function waitForRemovalEntry(entered: Promise<void>, controller: Promise<void>) {
  await Promise.race([entered, controller.then(() => {
    throw new Error("controller exited without dispatching destructive cleanup");
  })]);
}
test("private70 actual initial worker holds pool slot until destructive cleanup settles", async () => {
  materialized = true; liveIssue.number = snapshot.number = 70;
  const entered = deferred(), settle = deferred();
  let pollsWhilePending = 0;
  pendingRemoval = async () => { entered.resolve(); await settle.promise; };
  duringFreeList = poll => { if (poll > 1 && !messages.some(s => s.includes("cleanup removed"))) pollsWhilePending++; };
  // One-poll shutdown waits for all running jobs. Observe its pending drain, then
  // settle the exact mocked process boundary and require normal controller exit.
  let controllerSettled = false;
  const controller = onePoll().finally(() => { controllerSettled = true; });
  try {
    await waitForRemovalEntry(entered.promise, controller); await nextTurn();
    assert.equal(controllerSettled, false, "controller drain must wait for destructive settlement");
    assert.ok(!messages.some(s => s.startsWith("bye")));
    assert.equal(events.filter(e => e === "publish").length, 1);
  } finally {
    settle.resolve(); await controller;
  }
  assert.equal(controllerSettled, true);
  assert.equal(pollsWhilePending, 0); assert.equal(activity.size, 0);
  assert.ok(messages.some(s => s.includes("cleanup removed")));
});
test("private70 pool observation rejects settled controller when actual cleanup guard retains workspace", async () => {
  materialized = true; liveIssue.number = snapshot.number = 70; cleanupProblem = "base";
  const entered = deferred(), settle = deferred();
  let removalEntered = false, controllerSettled = false;
  pendingRemoval = async () => { removalEntered = true; entered.resolve(); await settle.promise; };
  const controller = onePoll().finally(() => { controllerSettled = true; });
  try {
    await assert.rejects(waitForRemovalEntry(entered.promise, controller), /controller exited without dispatching destructive cleanup/);
  } finally {
    settle.resolve(); await controller;
  }
  assert.equal(controllerSettled, true); assert.equal(removalEntered, false);
  assert.equal(activity.size, 0);
  assert.ok(messages.some(s => s.includes("cleanup retained")));
  assert.deepEqual(readFileSync(join(directory, "repos/40oleg__lifecycle-fixture/worktrees/issue-70/work/raw.log")), rawEvidence);
});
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
    assert.deepEqual(comments, history);
    assert.ok(!events.includes("status-patch"));
    assert.ok(!requests.some(r => r.includes("--remove-label")), "unknown ownership must not authorize unclaim");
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
    // An expired working status would authorize stale recovery without the local
    // setup hold. Preserve both these historical bytes and the unrelated comment.
    comments[0].body = '<!-- nona-status {"state":"working","ts":"2000-01-01T00:00:00.000Z","note":"historical bytes"} -->';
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
      assert.equal(requests.filter(r => r[0] === "gh" && r[1] === "issue" && r[2] === "edit" && r.includes("--add-label")).length, 1);
      assert.deepEqual(liveIssue.labels.map(l => l.name), ["nona-agent", "bug", "keep", "nona-agent:wip", "blocked"]);
      assert.deepEqual(comments, priorComments);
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
    assert.ok(!requests.some(r => r.includes("--remove-label")), "uncertain setup is held, not abandoned/released on the next poll");
    assert.deepEqual(liveIssue.labels.map(l => l.name), ["nona-agent", "bug", "keep", "nona-agent:wip", "blocked"]);
    assert.deepEqual(comments, priorComments);
    assert.ok(!events.includes("status-patch"));
  });
}

after(() => {
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + "nona-main-lifecycle-"));
  assert.equal(realpathSync(directory).toLowerCase(), resolve(directory).toLowerCase());
  const check = (path: string) => {
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name); assert.equal(lstatSync(child).isSymbolicLink(), false);
      if (entry.isDirectory()) check(child);
    }
  };
  check(directory); rmSync(directory, { recursive: true });
});
