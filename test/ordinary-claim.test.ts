import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { ordinaryResponse, type OrdinaryFixture } from "./ordinary-api.fixture.js";

process.env.NONA_REPO = "fixture/claims";
process.env.NONA_PROVIDER = "codex";
process.env.NONA_CLAIM_LABEL = "blocked";
const history = [{ id: 7, body: '<!-- nona-status {"state":"done"} -->', user: { login: "previous" } }];
const issue = () => ({ number: 42, title: "task", body: "", url: "fixture", state: "OPEN", assignees: [],
  labels: ["nona-agent", "bug", "keep"].map(name => ({ name })), milestone: { number: 8, title: "v0.2.0" } });
let live: ReturnType<typeof issue>, f: OrdinaryFixture, writes: string[][];
let before: ((args: string[]) => void) | undefined;
let onWait: (() => void) | undefined;
let waits = 0;
mock.module("node:timers/promises", { namedExports: {
  setTimeout: async (ms: number, _: unknown, options: { signal: AbortSignal }) => {
    assert.ok(ms > 0 && ms < 65_000);
    waits++;
    onWait?.();
    options.signal.throwIfAborted();
  },
} });
mock.module("../src/sh.ts", { namedExports: { sh: async (command: string, args: string[]) => {
  assert.equal(command, "gh");
  before?.(args);
  if (args[0] === "issue" && args[1] === "view") return JSON.stringify(live);
  if (args.includes("-X")) writes.push(args);
  const response = ordinaryResponse(args, f);
  if (response === undefined) throw new Error("unhandled request " + args.join(" "));
  return response;
} } });
const { OrdinaryClaim } = await import("../src/ordinary.js");
const { config } = await import("../src/config.js");
const signal = new AbortController().signal;
const make = (selected = structuredClone(live)) => new OrdinaryClaim(selected, async () => "v0.2.0");
beforeEach(() => {
  live = issue(); f = { issue: live, comments: structuredClone(history), events: [], actor: "owner" };
  writes = []; before = undefined; config.claimLabel = "blocked";
  onWait = undefined; waits = 0;
});

function exhausted() {
  return Object.assign(new Error("API rate limit exceeded (HTTP 403)"), { githubResetAt: Date.now() + 60_000 });
}

test("after a primary limit the active claim verifies ownership again without replaying any write", async () => {
  const claim = make();
  await claim.acquire(signal);
  const count = writes.length;
  let probes = 0;
  before = args => { if (args[1] === "user" && ++probes === 1) throw exhausted(); };
  await claim.assertOwned();
  assert.equal(waits, 1);
  assert.equal(probes, 2);
  assert.equal(writes.length, count);
  await claim.finish("done", "PR");
  await claim.assertReleased();
});

test("a handoff while waiting prevents terminal mutation and rechecks the publication guard", async () => {
  const claim = make();
  await claim.acquire(signal);
  const count = writes.length;
  let guards = 0;
  before = args => { if (args[1] === "user") throw exhausted(); };
  onWait = () => { before = undefined; f.events[0].id += 100; };
  await assert.rejects(claim.finish("done", "PR", async () => { guards++; }), /history changed/);
  assert.equal(guards, 2);
  assert.equal(writes.length, count);
});

test("a second limit, cancellation or ambiguous write retains the claim", async () => {
  for (const mode of ["repeat", "abort", "write"]) {
    const ctrl = new AbortController();
    const claim = make();
    await claim.acquire(ctrl.signal);
    const count = writes.length;
    let attempts = 0;
    before = args => {
      if (mode === "write" ? args.includes("-X") : args[1] === "user") { attempts++; throw exhausted(); }
    };
    if (mode === "abort") onWait = () => ctrl.abort();
    await assert.rejects(claim.heartbeat("review"), mode === "abort" ? /abort/i : /limit/);
    assert.equal(waits, mode === "write" ? 0 : 1);
    assert.equal(attempts, mode === "repeat" ? 2 : 1);
    assert.equal(writes.length, count);
    assert.ok(live.labels.some(l => l.name === "blocked"));
    before = undefined; onWait = undefined; waits = 0;
    live = issue(); f = { issue: live, comments: structuredClone(history), events: [], actor: "owner" };
  }
});

test("a freshly assigned milestone is pinned from the server and the verified receipt records its closure", async () => {
  const selected = structuredClone(live); selected.milestone.number = 0;
  const claim = make(selected);
  await claim.acquire(signal);
  await claim.finish("done", "reviewed", async () => {}, { verifiedHead: "a".repeat(40), base: "main" });
  const body = f.comments.at(-1)!.body;
  const receipt = JSON.parse(body.match(/<!-- nona-status (\{.*\}) -->/)![1]);
  assert.equal(receipt.milestone, 8);
  assert.equal(receipt.closedAt, "2026-11-17T02:02:00Z");
  assert.equal(receipt.verifiedHead, "a".repeat(40));
  assert.equal(receipt.repo, "fixture/claims");
  assert.equal(receipt.issue, 42);
  assert.equal(receipt.base, "main");
  assert.equal(receipt.state, "done");
  assert.match(receipt.nonce, /^[\da-f-]{36}$/i);
  assert.deepEqual(f.comments.slice(0, 1), history);
});

test("ordinary wip alone can prove ownership when no separate blocked label is configured", async () => {
  config.claimLabel = "";
  const claim = make();
  await claim.acquire(signal);
  assert.deepEqual(live.labels.map(l => l.name), ["nona-agent", "bug", "keep", "nona-agent:wip"]);
  live.labels.push({ name: "unrelated" });
  await claim.heartbeat("testing");
  await claim.finish("released", "paused");
  await claim.assertReleased();
  assert.deepEqual(live.labels.map(l => l.name), ["nona-agent", "bug", "keep", "unrelated"]);
});

for (const failure of ["actor", "marker", "foreign", "label-event", "version", "assignee", "read", "complex", "body"]) {
  test(`ordinary ${failure} handoff or uncertainty latches a hold across heartbeat, guards and terminal writes`, async () => {
    const claim = make();
    await claim.acquire(signal);
    const original = f.comments.at(-1)!.body;
    if (failure === "actor") f.actor = "other";
    if (failure === "marker") f.comments.at(-1)!.body += "adopted";
    if (failure === "foreign") f.comments.push({ id: 10, body: '<!-- nona-maintenance {"state":"working"} -->', user: { login: "owner" } });
    if (failure === "label-event") f.events[0].id += 40;
    if (failure === "version") live.milestone.number++;
    if (failure === "assignee") Object.assign(live, { assignees: [{ login: "replacement" }] });
    if (failure === "read") before = () => { throw new Error("ownership lookup timed out"); };
    if (failure === "complex") live.labels.push({ name: "complex" });
    if (failure === "body") live.body = "Additional implementation required";
    const count = writes.length;
    await assert.rejects(claim.heartbeat("still working"));
    before = undefined; f.actor = "owner"; f.comments.at(-1)!.body = original;
    await assert.rejects(claim.assertOwned());
    await assert.rejects(claim.finish("failed", "old worker"));
    assert.equal(writes.length, count);
    assert.ok(live.labels.some(l => l.name === "blocked"));
    assert.deepEqual(f.comments.slice(0, 1), history);
  });
}

test("handoff during terminal status readback leaves both claim labels untouched", async () => {
  const claim = make();
  await claim.acquire(signal);
  before = args => {
    if (args.includes("PATCH") && args.some(s => s.includes('"state":"done"'))) f.events[0].id += 100;
  };
  await assert.rejects(claim.finish("done", "PR"));
  assert.ok(live.labels.some(l => l.name === "blocked"));
  assert.ok(live.labels.some(l => l.name === "nona-agent:wip"));
  assert.ok(!writes.some(args => args.includes("DELETE")));
  await assert.rejects(claim.assertReleased());
});

test("failed close readback cannot produce a verified receipt or remove claims", async () => {
  const claim = make();
  await claim.acquire(signal);
  before = args => { if (live.state === "CLOSED" && !args.includes("-X")) throw new Error("unverified close"); };
  await assert.rejects(claim.finish("done", "verify", async () => {}, { verifiedHead: "a".repeat(40), base: "main" }));
  assert.ok(!f.comments.some(c => c.body.includes("verifiedHead")));
  assert.ok(live.labels.some(l => l.name === "blocked"));
});

test("a handoff during remote-head verification prevents the following close mutation", async () => {
  const claim = make();
  await claim.acquire(signal);
  const count = writes.length;
  const verify = async () => { f.comments.at(-1)!.body += " replaced"; };
  await assert.rejects(claim.finish("done", "verify", verify, { verifiedHead: "a".repeat(40), base: "main" }));
  assert.equal(live.state, "OPEN");
  assert.equal(writes.length, count);
});
