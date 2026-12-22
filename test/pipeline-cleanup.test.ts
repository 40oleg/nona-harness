import assert from "node:assert/strict";
import { mock, test } from "node:test";
process.env.NONA_REPO = "owner/cleanup-fixture";

test("unconfirmed tree cleanup stops the issue pipeline before fallback or another write", async () => {
  let launches = 0, writes = 0;
  mock.module("../src/agent.ts", { namedExports: { runAgent: async () => {
    if (++launches > 1) throw Error("unexpected second agent");
    return { ok: false, timedOut: true, error: "cleanup_failed", text: "unconfirmed tree PID 456" };
  } } });
  mock.module("../src/sh.ts", { namedExports: { sh: async (cmd: string, args: string[]) => {
    if (cmd === "git" && args[0] === "rev-parse") return "a".repeat(40);
    if (cmd === "git" && args[0] === "status") return "";
    throw Error("unexpected external command");
  } } });
  const { runPipeline } = await import("../src/pipeline.js");
  await assert.rejects(runPipeline({ number: 1, title: "fixture", body: "", url: "fixture" },
    { base: "main", branch: "fixture", dir: ".", resumed: false }, "codex", new AbortController().signal,
    { info() {}, warn() {}, error() {} }, async () => { ++writes; }), /unconfirmed tree PID 456/);
  assert.equal(launches, 1);
  assert.equal(writes, 1, "only the pre-agent check may run");
});
