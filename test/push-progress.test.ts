import assert from "node:assert/strict";
import { mock, test } from "node:test";

process.env.NONA_REPO = "40oleg/push-fixture";
const calls: string[][] = [];
let ahead = "0";
mock.module("../src/sh.ts", { namedExports: { sh: async (command: string, args: string[]) => {
  assert.equal(command, "git");
  calls.push(args);
  if (args[0] === "rev-parse") return "nona/issue-1";
  if (args[0] === "rev-list") return ahead;
  return "";
} } });
const { push, pushProgress } = await import("../src/git.js");
const ws = { branch: "nona/issue-1", base: "main", dir: "fixture", resumed: true };
test("progress at base leaves the existing remote branch intact", async () => {
  calls.length = 0;
  await pushProgress(ws);
  assert.ok(!calls.some(args => args[0] === "push"));
});
test("ordinary final and progress pushes use fast-forward update refspecs", async () => {
  ahead = "1";
  calls.length = 0;
  await push(ws);
  await pushProgress(ws);
  const pushes = calls.filter(args => args[0] === "push");
  assert.equal(pushes.length, 2);
  assert.ok(pushes.every(args => !args.some(arg => /^(?:--force|[+:])/.test(arg))));
});
test("reviewed publication passes the immutable commit rather than a movable ref to Git", async () => {
  calls.length = 0;
  const approved = "a".repeat(40);
  await push(ws, undefined, approved);
  assert.deepEqual(calls.at(-1), ["push", "-u", "origin", approved + ":refs/heads/nona/issue-1"]);
});
