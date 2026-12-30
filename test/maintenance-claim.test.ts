import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/maintenance-fixture";
process.env.NONA_PROVIDER = "codex";
process.env.NONA_CLAIM_LABEL = "blocked";
const head = "a".repeat(40), base = "b".repeat(40);
const pr = { number: 1001, url: "https://github.com/40oleg/maintenance-fixture/pull/1001", headRefName: "nona/issue-1", headRefOid: head,
  isDraft: false, mergeable: "CONFLICTING" as const, mergeStateStatus: "DIRTY", createdAt: "2026-11-01T00:00:00Z", statusCheckRollup: [] };
const historical = [
  { id: 10, body: '✅ old DONE\n<!-- nona-status {"state":"done","note":"original bytes"} -->', user: { login: "old-worker" } },
  { id: 11, body: '❌ old FAILED\n<!-- nona-status {"state":"failed","note":"original bytes"} -->', user: { login: "old-worker" } },
  { id: 12, body: "unrelated owner comment\r\nkeep bytes", user: { login: "owner" } },
];
let issue: any, pull: any, comments: any[], events: any[], requests: string[][], current: string | undefined;
let failure: string, hook: ((args: string[]) => void) | undefined;
let sequence = 100;
let update: (number: number, expected: string) => Promise<void>;
let compare: any, commit: any;
let onWait: (() => void) | undefined;
let files: { filename: string; previous_filename?: string }[], prLabels: string[];
mock.module("node:timers/promises", { namedExports: { setTimeout: async (_ms: number, _value: unknown, options: any) => {
  options?.signal?.throwIfAborted(); onWait?.(); options?.signal?.throwIfAborted();
} } });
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
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ labels: prLabels.map(name => ({ name })), headRefOid: pull.head.sha });
    if (path.endsWith("/files?per_page=100")) return files.map(f => JSON.stringify(f)).join("\n");
    if (path.endsWith("/issues/1001/labels") && method === "POST") {
      prLabels.push(...args.filter(a => a.startsWith("labels[]=")).map(a => a.slice(9)));
      return JSON.stringify(prLabels);
    }
    if (path === "user") return JSON.stringify({ login: "owner" });
    if (path.endsWith("/update-branch") && method === "PUT") {
      const expected = args.find(a => a.startsWith("expected_head_sha="))!.split("=")[1];
      await update(1001, expected); return JSON.stringify({ message: "Updating pull request branch.", url: "https://example.test/pr/1001" });
    }
    if (path.includes("/compare/")) return JSON.stringify(compare);
    if (path.includes("/commits/")) return JSON.stringify(commit);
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
  files = [{ filename: "README.md" }]; prLabels = [];
  pull = { number: 1001, state: "open", draft: false, body: null, changed_files: files.length,
    head: { ref: "nona/issue-1", sha: head, repo: { full_name: "40oleg/maintenance-fixture" } },
    base: { ref: "main", sha: base, repo: { full_name: "40oleg/maintenance-fixture" } } };
  compare = { base_commit: { sha: base }, merge_base_commit: { sha: "d".repeat(40) }, status: "behind", ahead_by: 0, behind_by: 1 };
  commit = { sha: "c".repeat(40), parents: [{ sha: head }, { sha: base }] };
  update = async (_number, expected) => { assert.equal(expected, head); pull.head.sha = commit.sha; };
  onWait = undefined;
});

const handoff = "Related to #1\n\n<!-- nona-hosted-evidence -->\nAwaiting hosted validation";
function evidenceClaim(isDraft: boolean, body = handoff) {
  pull.draft = isDraft;
  pull.body = body.replaceAll("\n", "\r\n");
  pull.milestone = { ...issue.milestone };
  return new MaintenanceClaim(1, { ...pr, body, isDraft, evidencePending: true }, "main",
    async () => current, async branch => branch === "main" ? pull.base.sha : pull.head.sha);
}

for (const draft of [true, false]) {
  test(`hosted evidence repair preserves draft=${draft} and its exact handoff through publication`, async () => {
    const c = evidenceClaim(draft);
    await c.acquire();
    await c.publish(new AbortController().signal, async (_, guard) => {
      await guard();
      pull.head.sha = commit.sha;
      return commit.sha;
    });
    await c.finish("done", "repair sent for verification");
    await c.assertReleased();
    assert.equal(pull.draft, draft);
    assert.equal(pull.body.replaceAll("\r\n", "\n"), handoff);
    assert.ok(!mutating().some(args => args.some(a => a.includes("/pulls/"))));
  });
}

for (const [name, change] of [
  ["draft promotion", () => pull.draft = false],
  ["removed marker", () => pull.body = "Related to #1"],
  ["changed report", () => pull.body += "!"],
  ["milestone number", () => pull.milestone.number++],
  ["milestone title", () => pull.milestone.title = "v0.2.0"],
  ["closed PR", () => pull.state = "closed"],
] as [string, () => void][]) {
  test(`hosted evidence ${name} stops publication and latches ownership uncertainty`, async () => {
    const c = evidenceClaim(true);
    await c.acquire();
    requests = [];
    change();
    await assert.rejects(c.publish(new AbortController().signal, async () => assert.fail("unexpected push")), /maintenance held/);
    await assert.rejects(c.finish("failed", "cannot release"), /maintenance held/);
    assert.ok(labelsOf().includes("blocked"));
    assert.deepEqual(mutating(), []);
  });
}

test("an evidence marker for another issue cannot authorize a draft repair", async () => {
  await assert.rejects(evidenceClaim(true, handoff.replace("#1", "#2")).acquire(), /handoff/);
  assert.deepEqual(mutating(), []);
});

test("a ready evidence PR converted to draft during publication retains the claim", async () => {
  const c = evidenceClaim(false);
  await c.acquire();
  requests = [];
  await assert.rejects(c.publish(new AbortController().signal, async () => {
    pull.head.sha = commit.sha;
    pull.draft = true;
    return commit.sha;
  }), /draft state/);
  await assert.rejects(c.finish("failed", "held"), /draft state/);
  assert.ok(labelsOf().includes("blocked"));
  assert.deepEqual(mutating(), []);
});

test("an ordinary maintenance selection cannot become an evidence repair", async () => {
  const c = claim();
  await c.acquire();
  requests = [];
  pull.body = handoff;
  await assert.rejects(c.heartbeat("stop"), /evidence/);
  await assert.rejects(c.finish("failed", "held"), /evidence/);
  assert.deepEqual(mutating(), []);
});

test("publication waits for the REST head to catch up to the verified push without resending", async () => {
  let remoteHead = head, sends = 0, waits = 0;
  const c = new MaintenanceClaim(1, pr, "main", async () => current,
    async branch => branch === "main" ? base : remoteHead);
  await c.acquire();
  onWait = () => { waits++; pull.head.sha = commit.sha; };
  const published = await c.publish(new AbortController().signal, async () => {
    sends++;
    requests = [];
    remoteHead = commit.sha;
    return commit.sha;
  });
  assert.equal(published, commit.sha);
  assert.equal(waits, 1);
  assert.equal(sends, 1);
  assert.ok(requests.filter(args => args.some(a => a.endsWith("/pulls/1001"))).length >= 2);
  assert.deepEqual(mutating(), []);
  await c.finish("done", "verified published head");
  await c.assertReleased();
});

for (const loss of ["sustained old REST head", "unrelated REST head", "foreign remote tip", "moved live base", "claim handoff"]) {
  test(`post-push ${loss} retains the claim and never replays the push`, async t => {
    let remoteHead = head, liveBase = base, sends = 0, waits = 0, now = Date.now();
    t.mock.method(Date, "now", () => now);
    const c = new MaintenanceClaim(1, pr, "main", async () => current,
      async branch => branch === "main" ? liveBase : remoteHead);
    await c.acquire();
    onWait = () => { waits++; now += 1_000; };
    await assert.rejects(c.publish(new AbortController().signal, async () => {
      sends++;
      requests = [];
      remoteHead = commit.sha;
      if (loss === "unrelated REST head") pull.head.sha = "d".repeat(40);
      if (loss === "foreign remote tip") remoteHead = "d".repeat(40);
      if (loss === "moved live base") liveBase = "d".repeat(40);
      if (loss === "claim handoff") events.push(event("unlabeled"), event("labeled", "foreign"));
      return commit.sha;
    }));
    assert.equal(sends, 1);
    if (loss === "sustained old REST head") assert.ok(waits > 0 && waits <= 30);
    else assert.equal(waits, 0, "only a lagging REST head with intact ownership may be retried");
    // Even converged metadata cannot undo the uncertainty of the preceding attempt.
    remoteHead = pull.head.sha = commit.sha;
    liveBase = base;
    await assert.rejects(c.finish("failed", "do not release"));
    assert.ok(labelsOf().includes("blocked"));
    assert.deepEqual(mutating(), []);
  });
}

test("BEHIND repairs validation labels for the pinned diff before triggering CI", async () => {
  files = [{ filename: "misc/moved.ts", previous_filename: "src/runtime/gc.ts" }];
  const c = claim(); await c.acquire();
  update = async () => {
    assert.deepEqual(prLabels.sort(), ["full-ci", "gc-stress"]);
    pull.head.sha = commit.sha;
  };
  assert.equal((await c.updateBranch(new AbortController().signal)).updated, true);
});

test("BEHIND stops before updating when the PR file inventory is incomplete", async () => {
  pull.changed_files = 2;
  const c = claim(); await c.acquire();
  await assert.rejects(c.updateBranch(new AbortController().signal), /file/i);
  assert.ok(!requests.some(args => args.includes("PUT")));
});

test("BEHIND owned API transition verifies parents, pins own new head, serializes heartbeat and releases only its claim", async () => {
  const c = claim(); await c.acquire();
  let heartbeat: Promise<void> | undefined;
  update = async (_number, expected) => {
    assert.equal(expected, head);
    pull.head.sha = commit.sha;
    heartbeat = c.heartbeat("during own asynchronous transition");
  };
  assert.deepEqual(await c.updateBranch(new AbortController().signal), { head: commit.sha, updated: true });
  await heartbeat;
  await c.assertOwned();
  await c.finish("done", "verified update; waiting for CI");
  await c.assertReleased();
  assert.deepEqual(comments.slice(0, 3), historical);
  assert.ok(!labelsOf().includes("blocked"));
  assert.equal(requests.filter(r => r.includes("PUT")).length, 1);
});

test("BEHIND accepted response stays pending until a proven merge is observed", async () => {
  const c = claim(); await c.acquire();
  let waits = 0;
  update = async () => {}; // 202 has no SHA and the head has not moved yet
  onWait = () => { if (++waits === 2) pull.head.sha = commit.sha; };
  assert.deepEqual(await c.updateBranch(new AbortController().signal), { head: commit.sha, updated: true });
  assert.equal(waits, 2);
  await c.assertOwned();
});

for (const first of ["Git", "REST"]) {
  test(`BEHIND observes the accepted merge on ${first} first and verifies both before release`, async () => {
    let remote = head, waits = 0;
    const c = new MaintenanceClaim(1, pr, "main", async () => current, async branch => branch === "main" ? base : remote);
    await c.acquire();
    update = async () => {
      if (first === "Git") remote = commit.sha;
      else pull.head.sha = commit.sha;
    };
    onWait = () => {
      waits++;
      assert.ok(labelsOf().includes("blocked"));
      remote = pull.head.sha = commit.sha;
    };
    assert.deepEqual(await c.updateBranch(new AbortController().signal), { head: commit.sha, updated: true });
    assert.equal(waits, 1);
    await c.finish("done", "both heads verified");
    await c.assertReleased();
    assert.equal(requests.filter(r => r.includes("PUT")).length, 1);
  });
}

for (const loss of ["different merge", "ownership", "revert"]) {
  test(`BEHIND rejects split observations followed by ${loss} without cleanup`, async () => {
    let remote = head;
    const c = new MaintenanceClaim(1, pr, "main", async () => current, async branch => branch === "main" ? base : remote);
    await c.acquire();
    update = async () => { remote = commit.sha; };
    onWait = () => {
      if (loss === "different merge") commit.sha = "f".repeat(40);
      if (loss === "ownership") events.push(event("unlabeled"), event("labeled"));
      remote = pull.head.sha = loss === "revert" ? head : commit.sha;
    };
    await assert.rejects(c.updateBranch(new AbortController().signal));
    await assert.rejects(c.finish("done", "unsafe"));
    assert.ok(labelsOf().includes("blocked"));
    assert.equal(requests.filter(r => r.includes("PUT")).length, 1);
    assert.ok(!requests.some(r => r.includes("DELETE")));
  });
}

test("BEHIND genuinely up-to-date history is a verified no-op with an accurate own release", async () => {
  const c = claim(); await c.acquire();
  compare = { base_commit: { sha: base }, merge_base_commit: { sha: base }, status: "ahead", ahead_by: 2, behind_by: 0 };
  commit = { sha: head, parents: [{ sha: base }] };
  assert.deepEqual(await c.updateBranch(new AbortController().signal), { head, updated: false });
  assert.ok(!requests.some(r => r.includes("PUT")));
  await c.finish("released", `already up to date at ${head}; no API write`);
  assert.match(own().body, /already up to date/);
  await c.assertReleased();
});

const apiLosses: [string, () => void][] = [
  ["head", () => pull.head.sha = "e".repeat(40)],
  ["nonce", () => own().body = own().body.replace(/"nonce":"[^"]+"/, '"nonce":"foreign"')],
  ["comment ID", () => own().id++],
  ["comment author", () => own().user.login = "foreign"],
  ["claim event ABA", () => events.push(event("unlabeled"), event("labeled"))],
  ["claim event actor", () => events[0].actor.login = "foreign"],
  ["claim removed", () => issue.labels = issue.labels.filter((l: any) => l.name !== "blocked")],
  ["unknown events", () => events.push({ event: "labeled" })],
  ["unknown comments", () => comments.push({ id: 900, body: "<!-- nona-maintenance broken -->", user: { login: "foreign" } })],
  ["active foreign comment", () => comments.push({ id: 900, body: '<!-- nona-status {"state":"working"} -->', user: { login: "foreign" } })],
  ["assignee", () => issue.assignees.push({ login: "foreign" })],
  ["WIP", () => issue.labels.push({ name: "nona-agent:wip" })],
  ["current version", () => current = "v0.2.0"],
  ["unavailable current version", () => current = undefined],
  ["milestone title", () => issue.milestone.title = "v0.2.0"],
  ["milestone ID", () => issue.milestone.number++],
  ["live base", () => pull.base.sha = "e".repeat(40)],
  ["unavailable live base", () => delete pull.base.sha],
  ["source repository", () => pull.head.repo.full_name = "foreign/repo"],
  ["base ref", () => pull.base.ref = "other"],
  ["draft", () => pull.draft = true],
];
for (const [name, lose] of apiLosses) {
  for (const phase of ["before write", "pending request"] as const) {
    test(`BEHIND ${name} changed ${phase} latches a hold with no foreign cleanup`, async () => {
      const c = claim(); await c.acquire(); requests = [];
      if (phase === "before write") hook = args => { if (args.some(a => a.includes("/compare/"))) lose(); };
      else update = async () => { lose(); };
      await assert.rejects(c.updateBranch(new AbortController().signal));
      hook = undefined;
      const history = structuredClone(comments), labels = structuredClone(issue.labels);
      const mutations = mutating().length;
      await assert.rejects(c.heartbeat("do not recover"));
      await assert.rejects(c.finish("failed", "do not unclaim"));
      assert.deepEqual(comments, history); assert.deepEqual(issue.labels, labels);
      assert.equal(mutating().length, mutations);
      assert.equal(requests.filter(r => r.includes("PUT")).length, phase === "before write" ? 0 : 1);
      assert.deepEqual(comments.slice(0, 3), historical);
    });
  }
}

for (const result of ["wrong parents", "reversed parents", "extra parent", "wrong commit SHA", "missing commit", "head/remote mismatch", "extra head advance"]) {
  test(`BEHIND rejects ${result} without adopting or releasing`, async () => {
    const c = result === "head/remote mismatch"
      ? new MaintenanceClaim(1, pr, "main", async () => current, async branch => branch === "main" ? base : head)
      : claim();
    await c.acquire();
    const h1 = commit.sha;
    if (result === "wrong parents") commit.parents[0].sha = "e".repeat(40);
    if (result === "reversed parents") commit.parents.reverse();
    if (result === "extra parent") commit.parents.push({ sha: "e".repeat(40) });
    if (result === "wrong commit SHA") commit.sha = head;
    if (result === "missing commit") commit = null;
    update = async () => { pull.head.sha = h1; };
    if (result === "extra head advance") hook = args => {
      if (args.some(a => a.includes("/commits/"))) pull.head.sha = "e".repeat(40);
    };
    await assert.rejects(c.updateBranch(new AbortController().signal));
    hook = undefined;
    const writes = mutating().length;
    await assert.rejects(c.assertOwned()); await assert.rejects(c.finish("done", "unsafe"));
    assert.equal(mutating().length, writes);
    assert.ok(labelsOf().includes("blocked"));
    assert.deepEqual(comments.slice(0, 3), historical);
  });
}

for (const uncertainty of ["422", "422 after foreign push", "transport", "pending timeout", "observation read", "cancel before write", "cancel pending"]) {
  test(`BEHIND ${uncertainty} is sticky uncertainty, never retry or failed-operation release`, async () => {
    const c = claim(); await c.acquire();
    const controller = new AbortController();
    if (uncertainty === "cancel before write") hook = args => { if (args.some(a => a.includes("/compare/"))) controller.abort(); };
    if (["422", "transport"].includes(uncertainty)) update = async () => { throw new Error(uncertainty); };
    if (uncertainty === "422 after foreign push") update = async (_number, expected) => {
      assert.equal(expected, head); pull.head.sha = "e".repeat(40); throw new Error("HTTP 422 expected_head_sha mismatch");
    };
    if (uncertainty === "pending timeout") update = async () => {};
    if (uncertainty === "observation read") update = async () => { failure = "GET:repos/40oleg/maintenance-fixture/pulls/1001"; };
    if (uncertainty === "cancel pending") update = async () => { controller.abort(); };
    await assert.rejects(c.updateBranch(controller.signal));
    failure = ""; hook = undefined;
    const writes = mutating().length;
    await assert.rejects(c.heartbeat("recovered")); await assert.rejects(c.finish("released", "unsafe"));
    assert.equal(mutating().length, writes);
    assert.equal(requests.filter(r => r.includes("PUT")).length, uncertainty === "cancel before write" ? 0 : 1);
    assert.ok(labelsOf().includes("blocked"));
    assert.deepEqual(comments.slice(0, 3), historical);
  });
}

test("BEHIND permits lagging/refreshing comparison metadata but pins the execution-time live base", async () => {
  pull.base.sha = "d".repeat(40);
  const c = new MaintenanceClaim(1, pr, "main", async () => current, async branch => branch === "main" ? base : pull.head.sha);
  await c.acquire();
  update = async () => { pull.base.sha = "e".repeat(40); pull.head.sha = commit.sha; };
  assert.deepEqual(await c.updateBranch(new AbortController().signal), { head: commit.sha, updated: true });
  await c.finish("done", "waiting for CI");
});

test("BEHIND accepts a slow, fully proven update without repeating the write", async () => {
  const c = claim(); await c.acquire();
  let time = Date.now();
  const clock = mock.method(Date, "now", () => time);
  hook = args => { if (args.some(a => a.includes("/commits/"))) time += 65_000; };
  try {
    assert.deepEqual(await c.updateBranch(new AbortController().signal), { head: commit.sha, updated: true });
    await c.finish("done", "verified update; waiting for CI");
    await c.assertReleased();
    assert.equal(requests.filter(r => r.includes("PUT")).length, 1);
    assert.ok(!labelsOf().includes("blocked"));
  } finally { clock.mock.restore(); }
});

test("BEHIND reconciliation has a wall-clock deadline as well as a bounded observation count", async () => {
  const c = claim(); await c.acquire();
  let time = Date.now(), waits = 0;
  const clock = mock.method(Date, "now", () => time);
  update = async () => {};
  onWait = () => { waits++; time += 180_000; };
  try {
    await assert.rejects(c.updateBranch(new AbortController().signal), /timed out/);
    assert.equal(waits, 1, "do not keep polling beyond the observation deadline");
    assert.ok(labelsOf().includes("blocked"));
  } finally { clock.mock.restore(); }
});

test("BEHIND cannot adopt a merge whose commit proof arrives after the observation deadline", async () => {
  const c = claim(); await c.acquire();
  let time = Date.now();
  const clock = mock.method(Date, "now", () => time);
  hook = args => { if (args.some(a => a.includes("/commits/"))) time += 180_000; };
  try {
    await assert.rejects(c.updateBranch(new AbortController().signal), /timed out/);
    await assert.rejects(c.assertOwned());
    assert.ok(labelsOf().includes("blocked"));
  } finally { clock.mock.restore(); }
});

for (const proof of ["unknown", "wrong base", "unproven ancestry", "unknown status", "negative counters", "wrong current commit", "identical wrong head", "ahead with zero distance"]) {
  test(`BEHIND ${proof} comparison/no-op proof holds before any API write`, async () => {
    const c = claim(); await c.acquire();
    compare = { base_commit: { sha: base }, merge_base_commit: { sha: base }, status: "ahead", ahead_by: 2, behind_by: 0 };
    commit = { sha: head };
    if (proof === "unknown") compare = null;
    if (proof === "wrong base") compare.base_commit.sha = head;
    if (proof === "unproven ancestry") compare.merge_base_commit.sha = head;
    if (proof === "unknown status") compare.status = "unknown";
    if (proof === "negative counters") compare.behind_by = -1;
    if (proof === "wrong current commit") commit.sha = base;
    if (proof === "identical wrong head") { compare.status = "identical"; compare.ahead_by = 0; }
    if (proof === "ahead with zero distance") compare.ahead_by = 0;
    await assert.rejects(c.updateBranch(new AbortController().signal));
    await assert.rejects(c.finish("released", "unsafe"));
    assert.ok(!requests.some(r => r.includes("PUT") || r.includes("DELETE")));
    assert.ok(labelsOf().includes("blocked"));
  });
}

for (const phase of ["before terminal", "during terminal delivery"]) {
  test(`BEHIND cancellation ${phase} never permits claim removal or another terminal attempt`, async () => {
    const c = claim(); await c.acquire();
    await c.updateBranch(new AbortController().signal);
    const controller = new AbortController();
    if (phase === "before terminal") controller.abort();
    else hook = args => { if (args.includes("PATCH")) controller.abort(); };
    requests = [];
    await assert.rejects(c.finish("done", "waiting for CI", controller.signal));
    hook = undefined;
    assert.ok(!requests.some(r => r.includes("DELETE")));
    if (phase === "before terminal") assert.deepEqual(mutating(), []);
    await assert.rejects(c.finish("released", "must stay held"));
    assert.ok(labelsOf().includes("blocked"));
  });
}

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
  ["unknown PR description", () => delete pull.body],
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
