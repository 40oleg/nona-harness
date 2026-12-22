import { test } from "node:test";
import assert from "node:assert/strict";
import { readChecks, advanceCapacity, releaseMemo, metrics } from "../src/throughput.js";

const sha = "a".repeat(40);
const check = (i: number) => ({ id: String(i), __typename: "CheckRun", name: i === 140 ? "Integrated " + sha : "suite "+i,
  status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { workflowRun: { workflow: { name:"PR validation" } } } });
const page = (start: number, n: number, more: boolean) => ({ data: {repository:{object:{oid:sha,statusCheckRollup:{
  contexts:{totalCount:141,pageInfo:{hasNextPage:more,endCursor:more?"next":null},nodes:Array.from({length:n},(_,i)=>check(start+i))}
}}}}});
test("141 checks retain the integration gate and a late failure",async()=>{
  const two = page(100,41,false);
  two.data.repository.object.statusCheckRollup.contexts.nodes[1].conclusion="FAILURE";
  const checks = await readChecks(sha,async cursor=>cursor?two:page(0,100,true));
  assert.equal(checks.length,141);
  assert.equal(checks[101].conclusion,"FAILURE");
  assert.equal(checks[140].workflowName,"PR validation");
  assert.equal(checks[140].name,"Integrated "+sha);
});
test("partial, duplicate, stale commit and GraphQL errors are holds",async()=>{
  for(const invalid of [page(100,40,false),page(99,41,false),{...page(100,41,false),errors:[{}]},page(100,41,true)]) {
    await assert.rejects(readChecks(sha,async cursor=>cursor?invalid:page(0,100,true)));
  }
  await assert.rejects(readChecks("b".repeat(40),async()=>page(0,100,true)));
});
test("reserve one worker under release pressure without starving single-worker installations",()=>{
  assert.equal(advanceCapacity(7,2,true),1);
  assert.equal(advanceCapacity(7,1,true),0);
  assert.equal(advanceCapacity(7,2,false),2);
  assert.equal(advanceCapacity(1,1,true),1);
});
test("worker reads share only a successful recent observation",async()=>{
  let calls=0, now=0;
  const memo=releaseMemo(()=>now);
  const read=async()=>{calls++;return "v0.39.0"};
  await Promise.all([memo(read),memo(read)]);
  await memo(read);
  assert.equal(calls,1);
  now=16000;
  await assert.rejects(memo(async()=>{throw Error("offline")}));
  await memo(read);
  assert.equal(calls,2);
});
test("worker time includes setup once and separates model duration",()=>{
  const m=metrics();
  m.finish(120,30,40,"published");
  m.finish(100,10,50,"failed");
  assert.deepEqual(m.snapshot(),{attempts:2,published:1,failed:1,setupMs:40,agentMs:90,totalMs:220});
});
