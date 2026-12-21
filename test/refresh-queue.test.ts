import assert from "node:assert/strict";
import { test } from "node:test";
import { RefreshQueue } from "../src/refresh-queue.js";
import { isNonaTarget } from "../src/nona-target.js";

const base = "a".repeat(40), head = "b".repeat(40);
const snapshot = (number: number, patch = {}) => ({ number, headRefOid: head, baseRefOid: base, pending: true, ...patch });
const eligible = () => new Map([[1, snapshot(81)], [2, snapshot(80)]]);
const jobs = [1,2,3,4].map(issue => ({ issue, kind: issue < 3 ? "update-branch" : issue === 3 ? "conflicts" : "ci-fix" }));
const ids = (rows: typeof jobs) => rows.map(j => j.issue);

test("both Nona names use the same policy, unrelated repositories do not", () => {
  assert.ok(isNonaTarget("40oleg/Nona"));
  assert.ok(isNonaTarget("nona-friends/nona"));
  assert.ok(!isNonaTarget("other/nona"));
});

test("select only the oldest eligible refresh without displacing repairs", () => {
  const q = new RefreshQueue();
  assert.deepEqual(ids(q.select(jobs, eligible())), [2,3,4]);
  assert.deepEqual(ids(q.select(jobs, eligible())), [2,3,4]); // unstarted work has no reservation
  assert.deepEqual(ids(q.select(jobs, eligible(), true)), [3,4]); // main advanced in this poll
});

test("reserve only at execution and rotate a failed API update", async () => {
  const q = new RefreshQueue();
  await assert.rejects(q.run(2, async () => {
    assert.deepEqual(ids(q.select(jobs, eligible())), [3,4]);
    throw Error("failed to acquire");
  }));
  assert.deepEqual(ids(q.select(jobs, eligible())), [1,3,4]);
});

test("same-base refresh waits only while the confirmed head is pending", () => {
  let now = 1;
  const q = new RefreshQueue(() => now);
  q.published(2, base, head);
  assert.deepEqual(ids(q.select(jobs, eligible())), [3,4]);
  now += 3 * 60 * 60 * 1000;
  assert.deepEqual(ids(q.select(jobs, eligible())), [2,3,4]);
});

test("settled checks, supersession, closure and loss of eligibility release the slot", () => {
  for (const patch of [{pending:false},{headRefOid:"c".repeat(40)},{baseRefOid:"d".repeat(40)},null]) {
    const q = new RefreshQueue();
    q.published(2, base, head);
    const live = eligible();
    if (patch) live.set(2,snapshot(80,patch)); else live.delete(2);
    assert.deepEqual(ids(q.select(jobs.filter(j=>j.issue!==2),live)),[1,3,4]);
  }
});
