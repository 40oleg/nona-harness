import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "owner/repo";
let calls: string[][], delays: number[], responses: (string | Error)[];
let readPage: ((args: string[]) => Promise<string>) | undefined;
mock.module("node:timers/promises", { namedExports: {
  setTimeout: async (ms: number) => { delays.push(ms); },
} });
mock.module("../src/sh.ts", { namedExports: {
  sh: async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (readPage && args[1] === "graphql") return readPage(args);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    assert.ok(response, "unexpected replay");
    return response;
  },
} });
const github = await import("../src/github.js");
beforeEach(() => { calls = []; delays = []; responses = []; readPage = undefined; });

test("Nona overlaps at most three inventories and preserves PR order on an isolated failure", async () => {
  const { config } = await import("../src/config.js");
  const repo = config.repo;
  try {
    config.repo = "nona-friends/nona";
    const prs = Array.from({ length: 8 }, (_, index) => ({
      number: index + 1, state: "OPEN", baseRefName: "main", headRefName: "nona/issue-" + (index + 1),
      headRefOid: String(index + 1).repeat(40), isCrossRepository: false,
      headRepository: { nameWithOwner: config.repo }, statusCheckRollup: [{ name: "quick" }],
    }));
    responses = [JSON.stringify(prs)];
    let active = 0, peak = 0;
    readPage = async args => {
      const oid = args.find(x => x.startsWith("sha="))!.slice(4);
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (oid === prs[0].headRefOid) await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      if (oid === prs[1].headRefOid) throw Error("HTTP 403");
      return JSON.stringify({ data: { repository: { object: { oid, statusCheckRollup: { contexts: {
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ id: oid, __typename: "CheckRun", name: "quick", status: "QUEUED" }],
      } } } } } });
    };
    const result = await github.listHarnessPRs("main");
    assert.equal(peak, 3);
    assert.equal(active, 0);
    assert.equal(calls.length, 9);
    assert.deepEqual(result.map(p => p.number), prs.map(p => p.number));
    assert.deepEqual(result.filter(p => p.incompleteChecks).map(p => p.number), [2]);
    for (const p of result) if (p.number !== 2) assert.equal(p.statusCheckRollup[0].id, p.headRefOid);
  } finally { config.repo = repo; }
});

test("paginated reads retry the same request with bounded backoff", async () => {
  responses = [new Error("Bad Gateway (HTTP 502)"), new Error("HTTP 503"), "[[]]"];
  assert.deepEqual(await github.listMilestones("all"), []);
  assert.deepEqual(delays, [250, 600]);
  assert.deepEqual(calls, Array(3).fill(["api", "--paginate", "--slurp", "repos/owner/repo/milestones?state=all&per_page=100"]));
});

test("issue view stops after three transient transport failures", async () => {
  responses = [new Error("connection reset by peer"), new Error("i/o timeout"), new Error("HTTP 504")];
  await assert.rejects(github.getIssue(1), /504/);
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [250, 600]);
});

test("a transient Windows gh launch failure does not interrupt issue polling", async () => {
  const failure = new Error("gh issue view 875 -R owner/repo --json number,title failed: spawn UNKNOWN");
  responses = [failure, JSON.stringify({ number: 875 })];
  assert.equal((await github.getIssue(875)).number, 875);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(delays, [250]);

  responses = [failure, failure, failure];
  await assert.rejects(github.getIssue(875), /spawn UNKNOWN/);
  assert.equal(calls.length, 5);
  assert.deepEqual(delays, [250, 250, 600]);
});

test("a startup failure may not replay writes or mask a missing gh executable", async () => {
  responses = [new Error("gh issue edit 875 --add-label blocked failed: spawn UNKNOWN")];
  await assert.rejects(github.addLabel(875, "blocked"), /spawn UNKNOWN/);
  responses = [new Error("gh issue view 875 failed: spawn gh ENOENT")];
  await assert.rejects(github.getIssue(875), /ENOENT/);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, []);
});

test("the pinned check inventory GraphQL query survives a dropped connection", async () => {
  const oid = "a".repeat(40);
  const nodes = Array.from({ length: 100 }, (_, n) =>
    ({ id: String(n), __typename: "CheckRun", name: "job-" + n, status: "IN_PROGRESS" }));
  const contexts = { nodes, totalCount: 100, pageInfo: { hasNextPage: false } };
  responses = [
    JSON.stringify([{ state: "OPEN", baseRefName: "main", headRefName: "nona/issue-1", headRefOid: oid,
      isCrossRepository: false, headRepository: { nameWithOwner: "owner/repo" }, statusCheckRollup: nodes }]),
    new Error("ECONNRESET"),
    JSON.stringify({ data: { repository: { object: { oid, statusCheckRollup: { contexts } } } } }),
  ];
  const [pr] = await github.listHarnessPRs("main");
  assert.equal(pr.statusCheckRollup.length, 100);
  assert.equal(calls[1][1], "graphql");
  assert.deepEqual(calls[1], calls[2]);
  assert.deepEqual(delays, [250]);
});

test("permanent read failures and ambiguous writes are never replayed by the transport", async () => {
  const path = "repos/owner/repo/issues/1/comments";
  for (const invoke of [
    () => github.maintenanceAPI("-X", "POST", path),
    () => github.maintenanceAPI(path, "-f", "body=hello"),
    () => github.maintenanceAPI(path, "--method=DELETE"),
    () => github.maintenanceAPI("graphql", "-f", "query=mutation { updateIssue }"),
    () => github.addLabel(1, "blocked"),
    () => github.updateBranch(1, "a".repeat(40)),
    () => github.commentPR(1, "hello"),
  ]) {
    calls = [];
    responses = [new Error("HTTP 502")];
    await assert.rejects(invoke(), /502/);
    assert.equal(calls.length, 1);
  }
  responses = [new Error("HTTP 403")];
  await assert.rejects(github.maintenanceAPI(path), /403/);
  assert.deepEqual(delays, []);
});

test("maintenance snapshots recover from gh connection drops on Windows", async () => {
  const path = "repos/owner/repo/issues/1";
  responses = [
    new Error("error connecting to api.github.com"),
    new Error("read tcp 127.0.0.1:443: wsarecv: An existing connection was forcibly closed by the remote host."),
    '{"number":1}',
  ];
  assert.deepEqual(await github.maintenanceAPI(path), { number: 1 });
  assert.deepEqual(calls, Array(3).fill(["api", path]));
  assert.deepEqual(delays, [250, 600]);
});

test("base head retries only the remote read and still validates its exact response", async () => {
  const { baseHead } = await import("../src/git.js");
  const sha = "a".repeat(40);
  responses = [
    new Error("fatal: unable to access 'https://github.com/owner/repo': Recv failure: Connection was reset"),
    sha + "\trefs/heads/main",
  ];
  assert.equal(await baseHead("main"), sha);
  assert.deepEqual(calls, Array(2).fill(["ls-remote", "origin", "refs/heads/main"]));
  assert.deepEqual(delays, [250]);
  for (const response of [
    new Error("fatal: Authentication failed"),
    new Error("HTTP 403"),
    new Error("fatal: Operation was canceled"),
    sha + "\trefs/heads/another",
  ]) {
    calls = [];
    responses = [response];
    await assert.rejects(baseHead("main"), /Authentication failed|HTTP 403|canceled|head is unavailable/);
    assert.equal(calls.length, 1);
  }
  assert.deepEqual(delays, [250]);
});

test("a stale claim cannot turn a connection error into a repeated write", async () => {
  responses = [new Error("error connecting to api.github.com")];
  await assert.rejects(github.maintenanceAPI("-X", "DELETE", "repos/owner/repo/issues/1/labels/blocked"), /connecting/);
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});
