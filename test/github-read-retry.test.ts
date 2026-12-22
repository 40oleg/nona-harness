import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

process.env.NONA_REPO = "owner/repo";
let calls: string[][], delays: number[], responses: (string | Error)[];
mock.module("node:timers/promises", { namedExports: {
  setTimeout: async (ms: number) => { delays.push(ms); },
} });
mock.module("../src/sh.ts", { namedExports: {
  sh: async (_cmd: string, args: string[]) => {
    calls.push(args);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    assert.ok(response, "unexpected replay");
    return response;
  },
} });
const github = await import("../src/github.js");
beforeEach(() => { calls = []; delays = []; responses = []; });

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
